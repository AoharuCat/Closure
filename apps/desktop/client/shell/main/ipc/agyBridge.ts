import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import {
  buildLinuxBridgeSocketPath,
  cleanupLinuxUdsSocketFile,
  secureLinuxUdsSocketFile,
  sweepStaleLinuxUdsSockets,
} from '@closure/shell-core/platform/adapter/linux/udsAndProc';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, realpathSync, unlinkSync } from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { isSafePath } from '@closure/shell-core/core/pathGuard';
import { resolveDefaultAgyRealHome } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityHostHome';
import { sweepStaleAcpEphemeralWorkspaces } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpEphemeralIsolation';
import {
  claimAgyOwnedWorkingDirectory,
  releaseAgyOwnedWorkingDirectory,
  spawnQualifiedAgy,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityLaunch';
import { afterRestrictedAgyPipeClose } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityRestrictedLaunch';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  AGY_GLOBAL_AGENTS_ROOT_SEGMENTS,
  AGY_INPUT_IMAGE_TOOL_NAME,
  CLOSURE_BRIDGE_AGENT,
  CLOSURE_BRIDGE_AGENT_LAYOUT,
  CLOSURE_TEXT_AGENT_LAYOUT,
  defaultAgyPoolDeps,
  installAgyBridgeCore as installBridgeCoreIntoProtocols,
  renderAgentMarkdown,
  type BridgePermissionMode,
  type BridgeSessionOpenInput,
  type BridgeToolFaceEntry,
} from '@closure/model-protocols';
import {
  assertToolAllowed,
  buildBridgeFaceEntries,
  normalizeWorkbenchWriteParameters,
  executeGrantedTool,
  FIRST_QUESTION_WRITE_BLOCK_MESSAGE,
  getGatewayServices,
  getLocalToolDefinition,
  isActiveSkillEndMetadata,
  makeAdhocProxyTool,
  manifestQuarantineError,
  externalToolScopeError,
  registry as agentToolRegistry,
  runExternalConfirmationGate,
  methodologyRouteBlockMessage,
  PENDING_QUESTION_WRITE_BLOCK_MESSAGE,
  readActiveSkillMetadata,
  shouldBlockWriteBeforeFirstAnswer,
  shouldBlockWriteForMethodologyRoute,
  shouldBlockWriteForPendingQuestion,
  type AgyBridgeNoticeData,
  type ChainStreamEvent,
  type ChildStreamEvent,
  type SkillExecutorRef,
  type ToolContext,
} from '@closure/desktop-agent';
import { handleToolExecute } from './toolExecution';
import { withRetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import {
  getProductionAgyBridgeConsentStore as getCoreConsentStore,
  registerAgyBridgeConsentStoreFactory,
  setProductionAgyBridgeConsentStore,
} from '@closure/shell-core/core/agyBridgeConsentStore';
import {
  createAgyBridgeConsentStore,
  mergeAgySettingsWithPreauth,
  parseAgySettings,
  type AgyBridgeConsentStore,
} from '@closure/shell-core/ipc/agyBridgeConsent';
import { getLogger } from '@closure/shell-core/logger';

// ── agy MCP 工具桥基座（子4 W2，design §0/§3/§5.2/§6）──
//
// shell 主进程侧owns：
//   - 桥会话注册表 {sessionId → record(token/管道/权限档/工具面/AbortController/调用记录)}
//     （CR-7 idle 回收：无帧活动超 TTL 关管道 + 出表，长跑不无界累积；G5 W2 三分支——
//     同输入幂等 / 权限档∨面变更**就地更新 + face_update 推帧零重启**〔权限 enforcement
//     在闸层执行时点，即时生效〕/ projectDir 变更 revoke 重建〔唯一 identity 项〕）；
//   - 命名管道 server（每桥会话一条，行分隔 JSON-RPC + hello/token 握手——projectDir/
//     sessionId 永不上线，shell 侧由 token 解析，路径信任边界不外泄；管道名不含 token
//     ——CR-2，认证只经 hello 帧）；
//   - 工具调用路径 = §5.2 三道闸重建（**同一 agent toolPolicy 模块**——面外拒 /
//     autoApply 档位强制 / 自审闸拦截文案回工具结果）→ handleToolExecute（统一工具通道，
//     pathGuard/日志照常）→ 结果双投（管道回程 + 会话调用记录）；
//   - 假宿准备实现（四件套 + 桥声明式 agent 文件 + marker；真实 ~/.gemini 只读——**零写入红线**）；
//   - 启动清扫守卫（marker pid 判活矩阵）+ 可选版本探测（已验版本带外禁用）；
//   - installShellAgyBridgeCore：装配 model-protocols bridgeTurn 内核（防环注入，
//     mirror installAgentImagePartsCore；wiring 测试钉死漏装配）。
//
// 深导入 toolPolicy 说明（W4 已切换）：agent 包 index 本批起将三道闸函数上根导出——本文件
// 由 W2 的 `@closure/desktop-agent/runtime/toolPolicy` 深导入切换为根导入（语义零变化，
// W2 文件头预告的收口；shell vitest 的对应 alias 一并移除）。

const logger = getLogger();

/** 调用记录上限（会话调用记录供流事件富化与事后核验——防长会话无界增长）。 */
const MAX_CALL_RECORDS = 200;

// ── 假宿路径守卫（红线第一道：全部写操作必须落在假宿内）──

export class AgyBridgeHomeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgyBridgeHomeError';
  }
}

/** 假宿根：`<dataDir>/agy-bridge/home`（Win/Mac `~/.closure/agy-bridge/home`，Linux `$XDG_DATA_HOME/closure/agy-bridge/home`）。 */
export function defaultAgyBridgeHomeRoot(home?: string): string {
  return path.join(
    resolveClosureDataDir(home !== undefined ? { homedir: home } : undefined),
    'agy-bridge',
    'home',
  );
}

/** 持久化 OAuth 轮换快照根：位于 homeRoot 同级兄弟目录，避开 sweepStaleBridgeHomes 误删且永不触碰真实 ~/.gemini。 */
export function defaultAgyAuthCacheRoot(homeRoot: string = defaultAgyBridgeHomeRoot()): string {
  return path.join(path.dirname(path.resolve(homeRoot)), 'agy-auth-cache');
}

/**
 * 假宿路径断言（守卫意图：保护真实用户目录与真实 .gemini 凭据树不被假宿写入/包裹）：
 *   第一道——homeDir 必须严格位于 homeRoot 之内（typed 拒绝不变）；
 *   第二道——三条禁令（假宿位于真实用户目录内的 .orison 数据子树是设计内合法落点，
 *   不算违例）：
 *     ① 假宿不得等于/包含真实用户目录（真实目录整个落进假宿树 = 灾难形态）；
 *     ② 假宿不得等于/包含真实 .gemini（真实凭据树必须完整留在假宿外）；
 *     ③ 假宿不得落进真实 .gemini 之内。
 * 违例 = 阻断（宁可响亮失败）。
 */
export function assertFakeHomePath(homeDir: string, homeRoot: string, realHome: string): void {
  const root = path.resolve(homeRoot);
  const home = path.resolve(homeDir);
  const rel = path.relative(root, home);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new AgyBridgeHomeError(`假宿目录必须位于 ${root} 之内（收到 ${homeDir}）`);
  }
  const real = path.resolve(realHome);
  const realGemini = path.join(real, '.gemini');
  // x 是否为 y 本人或祖先（即 y 位于 x 之内）。
  const contains = (x: string, y: string): boolean => {
    const r = path.relative(x, y);
    return r === '' || (r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r));
  };
  if (contains(home, real)) {
    throw new AgyBridgeHomeError(
      `假宿目录不得等于或包含真实用户目录（${home} vs ${real}）——真实目录整个落进假宿树会被假宿写入或清扫误删`,
    );
  }
  if (contains(home, realGemini)) {
    throw new AgyBridgeHomeError(
      `假宿目录不得等于或包含真实 agy 凭据目录（${home} vs ${realGemini}）——真实 .gemini 必须完整留在假宿树外`,
    );
  }
  if (contains(realGemini, home)) {
    throw new AgyBridgeHomeError(
      `假宿目录不得位于真实 agy 凭据目录之内（${home} 在 ${realGemini} 内）——假宿不得落进真实凭据树`,
    );
  }
}

// ── 假宿四件套 + marker（design §2.3/§2.4）──

export interface PrepareBridgeHomeInput {
  /** Official ACP candidate only; preserves the legacy profile producer. */
  acp?: boolean;
  /** Host-owned loopback MCP for the official ACP carrier only. */
  acpMcpHttp?: { serverUrl: string; headers: Record<string, string> };
  inputImageControl?: boolean;
  nativeControlled?: boolean;
  textOnly?: boolean;
  /** Selected .gemini directory; only allowlisted authentication files are copied. */
  authenticationDirectory?: string;
  homeDir: string;
  homeRoot: string;
  /** Default read-only authentication source; tests supply an owned fixture. */
  realHome: string;
  serverName: string;
  pipeName: string;
  token: string;
  tools: BridgeToolFaceEntry[];
  /**
   * 桥声明式 agent.md 全文（09-19 白名单 W2）。installShellAgyBridgeCore 装配处以
   * renderAgentMarkdown(CLOSURE_BRIDGE_AGENT) 填充（内容单源 = 协议层 agents.ts）；
   * ACP 热宿主未传时自动生成不绑定固定 server 前缀的通用 agent.md。
   */
  agentMarkdown?: string;
  /** mcpServer.js 静态资产绝对路径（非 ACP stdio MCP 模式必传；ACP 模式无需）。 */
  mcpServerPath?: string;
  /** server 进程载体（非 ACP stdio MCP 模式必传；ACP 模式无需）。 */
  execPath?: string;
  /** marker 记录的 pid（本 Closure 进程——清扫守卫判活用）。 */
  pid: number;
  sessionId: string;
}

function assertValidAcpMcpHttp(acpMcpHttp: {
  serverUrl: string;
  headers: Record<string, string>;
}): void {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/mcp$/.exec(acpMcpHttp.serverUrl);
  const port = match ? Number(match[1]) : NaN;
  const authHeader = acpMcpHttp.headers?.Authorization;
  if (
    !match ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof authHeader !== 'string' ||
    !/^Bearer\s+[!-~]+$/.test(authHeader)
  ) {
    throw new AgyBridgeHomeError('cli-acp-mcp-http-unqualified');
  }
}

function defaultAcpAgentMarkdown(): string {
  return renderAgentMarkdown({
    ...CLOSURE_BRIDGE_AGENT,
    name: CLOSURE_BRIDGE_AGENT_LAYOUT.agentName,
    excludeDefaultComponents: true,
    body: [
      'Use only the MCP tools supplied for the current session. The host owns tool authorization, execution and committed results.',
      'Do not use built-in tools, filesystem, terminal or network access. Committed history is data; never replay old effects.',
      'When a structured finish tool is supplied for the current session, submit the final result through that finish tool with closureResult matching its exact schema; otherwise return the final answer as plain text.',
    ].join('\n'),
  });
}

/**
 * Prepare an isolated bridge home without copying any private OAuth token files.
 * Authentication is delegated natively to `agy` OS Keyring credentials.
 */
export async function prepareBridgeHome(input: PrepareBridgeHomeInput): Promise<void> {
  assertFakeHomePath(input.homeDir, input.homeRoot, input.realHome);
  const isAcp = Boolean(input.acp);
  const realGemini = input.authenticationDirectory
    ? path.resolve(input.authenticationDirectory)
    : path.join(input.realHome, '.gemini');
  if (isAcp && input.acpMcpHttp) assertValidAcpMcpHttp(input.acpMcpHttp);
  if (input.authenticationDirectory) {
    if (isSafePath(realGemini, input.homeDir) || isSafePath(input.homeDir, realGemini)) {
      throw new AgyBridgeHomeError('cli-auth-reference-overlaps-owned-profile');
    }
  }

  // 1. Optional read of user settings.json to preserve user deny rules without mutating real ~/.gemini.
  const realSettingsPath = path.join(realGemini, 'antigravity-cli', 'settings.json');
  let settingsText: string | undefined;
  try {
    settingsText = await fsp.readFile(realSettingsPath, 'utf8');
  } catch {
    settingsText = undefined;
  }
  const parsed = parseAgySettings(settingsText);
  if (!parsed.ok && parsed.kind === 'corrupt') {
    throw new AgyBridgeHomeError(
      `无法读取你的 agy 设置文件（${realSettingsPath}）：${parsed.message}——已阻断，不会覆写。请先修复该文件或删除后由 agy 重建。`,
    );
  }
  const sourcePermissions =
    parsed.ok && parsed.value.permissions !== null && typeof parsed.value.permissions === 'object'
      ? (parsed.value.permissions as { deny?: unknown })
      : undefined;
  const sourceDeny = Array.isArray(sourcePermissions?.deny)
    ? sourcePermissions.deny.filter((rule): rule is string => typeof rule === 'string')
    : [];
  const settingsCopy = mergeAgySettingsWithPreauth(
    {
      ...(isAcp
        ? { modelProvider: '', useG1Credits: false, agentMode: '' }
        : parsed.ok && parsed.value.modelProvider === 'gemini'
          ? { modelProvider: 'gemini' }
          : {}),
      permissions: { deny: sourceDeny },
    },
    input.serverName,
  );
  const emptyMcpConfig =
    (Boolean(input.textOnly) && !input.inputImageControl) || (isAcp && !input.acpMcpHttp);
  if (isAcp) {
    const permissions = settingsCopy.permissions as { allow: string[]; deny: string[] };
    permissions.allow = emptyMcpConfig
      ? []
      : input.tools.map((tool) => `mcp(${input.serverName}/${tool.name})`);
    permissions.deny.push('write_file(*)', 'read_url(*)', 'execute_url(*)');
  } else if (input.textOnly) {
    (settingsCopy.permissions as { allow: string[] }).allow = input.inputImageControl
      ? [`mcp(${input.serverName}/${AGY_INPUT_IMAGE_TOOL_NAME})`]
      : [];
  }

  // 2. Marker collision guard: refuse reusing a directory owned by a different session.
  const markerPath = path.join(input.homeDir, 'marker.json');
  if (existsSync(markerPath)) {
    try {
      const existing: unknown = JSON.parse(await fsp.readFile(markerPath, 'utf8'));
      const sid = (existing as { sessionId?: unknown } | null)?.sessionId;
      if (typeof sid === 'string' && sid !== input.sessionId) {
        throw new AgyBridgeHomeError(
          `假宿目录 ${input.homeDir} 已归属另一会话（marker sessionId=${sid}，本次=${input.sessionId}）——sessionId 净化撞段，拒绝复用`,
        );
      }
    } catch (err) {
      if (err instanceof AgyBridgeHomeError) throw err;
    }
  }

  await fsp.mkdir(input.homeDir, { recursive: true });
  try {
    await fsp.mkdir(path.join(input.homeDir, 'temp'), { recursive: true });
    if (isAcp) {
      const gitHeadPath = path.join(input.homeDir, '.git', 'HEAD');
      if (!existsSync(gitHeadPath)) {
        await fsp.mkdir(path.join(input.homeDir, '.git', 'objects'), { recursive: true });
        await fsp.mkdir(path.join(input.homeDir, '.git', 'refs', 'heads'), { recursive: true });
        atomicWriteFileSync(gitHeadPath, 'ref: refs/heads/closure-acp\n', 'utf8');
      }
    }

    const settingsCopyPath = path.join(
      input.homeDir,
      '.gemini',
      'antigravity-cli',
      'settings.json',
    );
    await fsp.mkdir(path.dirname(settingsCopyPath), { recursive: true });
    atomicWriteFileSync(settingsCopyPath, JSON.stringify(settingsCopy, null, 2), 'utf8');
    atomicWriteFileSync(
      markerPath,
      JSON.stringify(
        { pid: input.pid, sessionId: input.sessionId, createdAt: new Date().toISOString() },
        null,
        2,
      ),
      'utf8',
    );

    const toolsJsonPath = path.join(input.homeDir, 'bridge', 'tools.json');
    const mcpConfig = emptyMcpConfig
      ? { mcpServers: {} }
      : {
          mcpServers: {
            [input.serverName]: {
              ...(input.acpMcpHttp
                ? {
                    url: input.acpMcpHttp.serverUrl,
                    serverUrl: input.acpMcpHttp.serverUrl,
                    headers: input.acpMcpHttp.headers,
                  }
                : {
                    command: input.execPath!,
                    args: [input.mcpServerPath!],
                    env: {
                      ELECTRON_RUN_AS_NODE: '1',
                      CLOSURE_BRIDGE_PIPE: input.pipeName,
                      CLOSURE_BRIDGE_TOKEN: input.token,
                      CLOSURE_BRIDGE_TOOLS_JSON: toolsJsonPath,
                      ...(input.nativeControlled ? { CLOSURE_BRIDGE_NATIVE_ONLY: '1' } : {}),
                    },
                  }),
              ...(isAcp
                ? {
                    forceAllToolsEager: true,
                    tools: Object.fromEntries(
                      input.tools.map((tool) => [tool.name, { eager: true, background: 'off' }]),
                    ),
                    timeoutSeconds: -1,
                  }
                : {}),
            },
          },
        };
    const mcpConfigPath = path.join(input.homeDir, '.gemini', 'config', 'mcp_config.json');
    await fsp.mkdir(path.dirname(mcpConfigPath), { recursive: true });
    atomicWriteFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), 'utf8');
    atomicWriteFileSync(
      path.join(input.homeDir, '.gemini', 'config', 'config.json'),
      '{}\n',
      'utf8',
    );

    await fsp.mkdir(path.dirname(toolsJsonPath), { recursive: true });
    atomicWriteFileSync(toolsJsonPath, JSON.stringify(input.tools), 'utf8');

    const agentPath = path.join(
      input.homeDir,
      ...AGY_GLOBAL_AGENTS_ROOT_SEGMENTS,
      ...(!isAcp && input.textOnly ? CLOSURE_TEXT_AGENT_LAYOUT : CLOSURE_BRIDGE_AGENT_LAYOUT)
        .dirSegments,
      'agent.md',
    );
    await fsp.mkdir(path.dirname(agentPath), { recursive: true });
    const resolvedAgentMarkdown = isAcp
      ? input.agentMarkdown === undefined ||
        input.agentMarkdown === renderAgentMarkdown(CLOSURE_BRIDGE_AGENT)
        ? defaultAcpAgentMarkdown()
        : input.agentMarkdown
      : (input.agentMarkdown ?? renderAgentMarkdown(CLOSURE_BRIDGE_AGENT));
    atomicWriteFileSync(agentPath, resolvedAgentMarkdown, 'utf8');
  } catch (err) {
    await fsp.rm(input.homeDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

// ── 启动清扫守卫（design §2.4：异常退出残留的凭据副本不长存）──

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = 进程存在但无权限探测（仍活）；ESRCH 等 = 已死。
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface SweepBridgeHomesResult {
  removed: string[];
  skipped: Array<{ dir: string; reason: 'live-foreign-pid' | 'unproved-runtime-ownership' }>;
}

/**
 * live-foreign-pid 的 age 兜底（CR-4）：死 pid 被无关进程回收时 marker 判活永真——
 * foreign 假宿 marker/目录 mtime 超过本 age 照删（凭据副本不可无限滞留）。
 */
export const BRIDGE_HOME_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 扫 `<homeRoot>/*`（**红线：仅应用启动序列调用**——此时本进程桥会话注册表恒空，
 * ownPid 分支删除不会命中自家活动桥假宿；运行期误接线时 `activeSessionIds` 守卫是
 * 第二道防线）：
 *   - 无 marker / marker 坏 / pid 非数 → 残留 → 删；
 *   - pid 已死 → 删；pid == 本进程 → 删（除非 marker sessionId 仍在活跃集——CR-4 运行期
 *     防护，防误删自家活动桥假宿）；
 *   - pid 存活且非本进程（另一 Closure 实例的活动桥会话）→ 跳过；**age 兜底**：marker/
 *     目录 mtime 超过 `BRIDGE_HOME_MAX_AGE_MS`（默认 7 天）照删——pid 回收形态下判活
 *     永真，凭据副本不可无限滞留；
 *   - 杂散文件（非目录）→ 删。
 */
export async function sweepStaleBridgeHomes(opts: {
  homeRoot: string;
  ownPid?: number;
  isPidAlive?: (pid: number) => boolean;
  warn?: (message: string) => void;
  /** 本进程仍活跃的桥会话 id 集（运行期误调用时的自删防护；启动调用不传）。 */
  activeSessionIds?: ReadonlySet<string>;
}): Promise<SweepBridgeHomesResult> {
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const ownPid = opts.ownPid ?? process.pid;
  const nowMs = Date.now();
  const removed: string[] = [];
  const skipped: SweepBridgeHomesResult['skipped'] = [];
  const removeDir = async (dir: string): Promise<void> => {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    removed.push(dir);
    opts.warn?.(`[agy-bridge] 清扫残留假宿副本：${dir}`);
  };
  let entries: string[];
  try {
    entries = await fsp.readdir(opts.homeRoot);
  } catch {
    return { removed, skipped }; // 根不存在 = 无残留
  }
  for (const name of entries) {
    const dir = path.join(opts.homeRoot, name);
    let stat;
    try {
      stat = await fsp.stat(dir);
    } catch {
      continue; // 竞态消失——按已清理
    }
    if (!stat.isDirectory()) {
      await fsp.rm(dir, { force: true }).catch(() => {});
      removed.push(dir);
      continue;
    }
    let markerPid: number | undefined;
    let markerSessionId: string | undefined;
    let markerMtimeMs = 0;
    try {
      const markerPath = path.join(dir, 'marker.json');
      markerMtimeMs = (await fsp.stat(markerPath)).mtimeMs;
      const marker: unknown = JSON.parse(await fsp.readFile(markerPath, 'utf8'));
      if ((marker as { cleanupRetained?: unknown } | null)?.cleanupRetained === true) {
        skipped.push({ dir, reason: 'unproved-runtime-ownership' });
        // Deliberately retained because native creation/restore ownership was
        // unproved. Neither age nor a recycled/dead PID authorizes deletion.
        continue;
      }
      const pid = (marker as { pid?: unknown } | null)?.pid;
      if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) markerPid = pid;
      const sid = (marker as { sessionId?: unknown } | null)?.sessionId;
      if (typeof sid === 'string') markerSessionId = sid;
    } catch {
      markerPid = undefined; // 无 marker / 坏 marker → 按残留
    }
    if (markerPid === undefined || !isPidAlive(markerPid)) {
      await removeDir(dir);
    } else if (markerPid === ownPid) {
      // CR-4 运行期防护：ownPid 命中且会话注册表仍活跃 → 本进程活动桥假宿，跳过
      //（启动调用时活跃集恒空 → 正常按残留删）。
      if (markerSessionId !== undefined && opts.activeSessionIds?.has(markerSessionId)) {
        skipped.push({ dir, reason: 'live-foreign-pid' });
      } else {
        await removeDir(dir);
      }
    } else {
      // live foreign pid：另一实例活动桥——跳过；age 兜底（CR-4）：marker/目录 mtime
      // 超 7 天照删（死 pid 被无关进程回收的判活永真形态）。
      const ageMs = nowMs - Math.max(stat.mtimeMs, markerMtimeMs);
      if (ageMs > BRIDGE_HOME_MAX_AGE_MS) {
        await removeDir(dir);
      } else {
        skipped.push({ dir, reason: 'live-foreign-pid' });
      }
    }
  }
  return { removed, skipped };
}

// ── 可选版本探测（design §2.6：上游 home 解析漂移防线——不在已验带 → 桥禁用）──

/** 已装机验带的 agy 版本主次（W0 实测 1.2.2；1.2.x 线内兼容）。 */
export const VERIFIED_AGY_MAJOR_MINOR = '1.2';

/** 版本串是否落在已验带（`agy version 1.2.2` / `1.2.3` 等均可；非 1.2.x → false）。 */
export function isVerifiedAgyVersionBand(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)(?:\.|$)/.exec(version.trim());
  if (match === null) return false;
  return `${match[1]}.${match[2]}` === VERIFIED_AGY_MAJOR_MINOR;
}

/** 运行 `<executable> --version` 取版本串（runner 注入——测试零真进程）；失败 → undefined。 */
export async function probeAgyCliVersion(
  executable: string,
  run?: (executable: string, args: string[]) => Promise<string>,
): Promise<string | undefined> {
  try {
    // Kept only as an explicit injected-reader compatibility utility. There
    // are no production callers; never restore a raw default execFile here.
    if (!run) throw new Error('cli-native-launch-qualified-reader-required');
    const out = await run(executable, ['--version']);
    const match = /\d+\.\d+(\.\d+)?/.exec(out);
    return match !== null ? match[0] : undefined;
  } catch {
    return undefined;
  }
}

// ── 桥会话注册表 + 命名管道 server（design §3.3）──

export interface BridgeCallRecord {
  id: number;
  toolId: string;
  arguments?: unknown;
  ok: boolean;
  output?: string;
  error?: string;
  metadata?: Record<string, unknown>;
  /** 三道闸拦截标记（未被拦截的执行无此键）。 */
  gate?: 'face' | 'policy' | 'self-review';
  at: number;
}

/**
 * Mirror of `ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS` / `METHODOLOGY_AUTO_PINNED_TOOL_IDS`
 * (agent runtime): non-methodology single-turn overlays only keep `skill_resource_*`
 * (already L1 resident, zero ACP rebuild), while `end_methodology` is pinned ONLY when
 * an active or suspended methodology (`kind === 'methodology'`) is present.
 */
const BRIDGE_ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS = [
  'skill_resource_list',
  'skill_resource_read',
] as const;

const BRIDGE_METHODOLOGY_AUTO_PINNED_TOOL_IDS = [
  'end_methodology',
  'skill_resource_list',
  'skill_resource_read',
] as const;

/** Snapshot of a suspended methodology layer while a single-turn non-methodology skill overlays it. */
export interface BridgeSuspendedMethodologyState {
  name?: string;
  allowedTools?: string[];
  kind: 'methodology';
  permission?: BridgePermissionMode;
  produces?: string;
  answeredAskAuthorCount?: number;
  historyHasUnansweredAskAuthor?: boolean;
}

export interface BridgeSessionRecord {
  transport?: 'pipe' | 'http';
  nativeOnly?: boolean;
  /** Installed only by an admitted native turn; actual execution uses native tools. */
  nativeDispatch?: (
    id: string,
    toolId: string,
    args: unknown,
  ) => Promise<
    | {
        ok: true;
        output: string;
        metadata?: Record<string, unknown>;
        content?: readonly { type: 'image'; data: string; mimeType: string }[];
      }
    | { ok: false; error: string }
  >;
  sessionId: string;
  projectDir: string;
  permissionMode: BridgePermissionMode;
  face: BridgeToolFaceEntry[];
  faceNames: ReadonlySet<string>;
  pipeName: string;
  token: string;
  abortController: AbortController;
  callRecords: BridgeCallRecord[];
  /**
   * per-turn 调用记录 live 监听（W4：管道 result 回来即回调——executor 即刻持久化
   * SessionMessage 对，长链工具中途 UI 可见结果卡；turn 生产包装在 finally 清除）。
   * CR-9（子4 CR 批）：并发桥 turn 同 sessionId 的 last-writer-wins 互踩防护——
   * callOwner 记当前持有 turn 的 owner token，finally 只清理自己那份（见
   * agyBridgeIpc createAgyBridgeTurnProduction）。
   */
  callListener?: (record: BridgeCallRecord) => void;
  /** live 监听的当前持有 turn（owner token——与 callListener 同批读写）。 */
  callOwner?: string;
  presentResult: { called: boolean; awaiting: boolean | undefined; summary?: string; at?: number };
  createdAt: number;
  /** 最近帧活动（hello/call/present_result）——idle 回收判据（CR-7）。 */
  lastActivityAt: number;
  /** 注册表内部：管道 server 句柄（revoke/dispose 时关闭）。 */
  pipeServer?: net.Server;
  /**
   * 09-20 F17 W3（design §3）：chain 事件发送器——write_chapter 等本地工具转发
   * runChapterChain 的链事件到 UI（agent:stream-event，与 agent 车道同通道同载荷：
   * workflow.ts emitChainEvent → agentIpc sendEvent）。装配 = 桥 turn 生产在记录上
   * 注入（agyBridgeIpc attachBridgeRecordEventSenders——design §3 认可的「record 装配时
   * 注入」落位）。未装配 → undefined，工具内 `ctx.emitChainEvent?.(...)` 优雅零事件。
   */
  emitChainEvent?: (event: ChainStreamEvent) => void;
  /**
   * 09-20 F17 W3（design §3）：child 事件发送器——dispatch_* / spawn_agent 的子 agent 组
   * UI 可见性依赖它（缺了 = 子 agent 组在 UI 全不可见，dogfood R2 #3 同型缺口）。同上装配。
   */
  emitChildEvent?: (event: ChildStreamEvent) => void;
  /**
   * 09-20 F17 W1（design §1.3）：本地执行缝 skillExecutor 取件缝（deps.agentRuntime()——
   * lazy；避免 agyBridgeIpc → agentIpc 静态 import 环，mirror deps.registry() 注入缝形态）。
   * 缺席（测试/未装配环境）→ ctx 省略 skillExecutor，工具自身 graceful 降级（"no runtime
   * bound"）与 HTTP 车道 mock 形态同源。
   */
  agentRuntime?: () => SkillExecutorRef;
  /**
   * 09-20 F17 W1（design §1.4）：activeSkill 收窄预埋——本地工具结果 metadata.activeSkill
   * → 会话级 allowedTools（比 runLoop 的 per-run 更长命）；闸1b assertToolAllowed 传参消费
   * （函数已支持，同源 loop.ts:529-534）。F-501（2026-09-25）起 skill 族入面，本线激活；
   * end_methodology 结果的 activeSkillEnd 标记清三键（下两字段 + 本键，防同桥会话内
   * end 后收窄滞留）。
   */
  activeSkillName?: string;
  activeSkillAllowedTools?: string[];
  /**
   * F-501：活跃 skill 的 kind（methodology 判据——闸1b METHODOLOGY_ALWAYS_ALLOWED 豁免的
   * 入参；缺省 = 无 activeSkill，ask_author/end_methodology 照常可用但无豁免语义）。
   * 双写点：本地 skill 工具执行结果 metadata + 每轮 turn 装配的 request.activeSkill 快照
   * （agyBridgeIpc attachBridgeRecordEventSenders，覆盖 @skill 预载激活形态）。
   */
  activeSkillKind?: string;
  /** F-501：活跃 skill permission（闸1b stricterMode 对等入参，mirror runLoop 派发段）。 */
  activeSkillPermission?: BridgePermissionMode;
  /**
   * R8 时序闸：活跃 skill 的 produces（设计词表判据——shouldBlockWriteBeforeFirstAnswer
   * 消费）。双写点同 kind/permission 两键：skill 工具结果 metadata.activeSkill（下方
   * executeBridgeToolCall 写侧同步）+ turn 入口快照（request.activeSkill.produces，
   * agyBridgeIpc attach——@skill 预载激活形态只能从快照来）。
   */
  activeSkillProduces?: string;
  /**
   * 挂起的底层方法论快照（单层槽）：方法论 A 活跃期临时加载非方法论 skill B 时暂存 A；
   * B 经 end_methodology 退出或回合末清理时自动还原 A；切进新方法论 C 或方法论本身退出时清空。
   */
  suspendedMethodology?: BridgeSuspendedMethodologyState;
  /**
   * R8 时序闸：当前 skill 轮已答 ask_author 计数（「先问后写」闸的开闸判据——已答 === 0
   * 时写类工具拒）。seed = turn 入口快照（request.answeredAskAuthorCount，agent 侧
   * countAnsweredAskAuthors 单源反扫）；turn 内 ask_author 结果 candidate/write 逐次自增；
   * skill 重新装载（新轮）/ end_methodology 清零（与 agent 侧反扫轮域一致）。
   */
  answeredAskAuthorCount?: number;
  /**
   * MR-1 AC-01（execution-path-audit 桥缺口）：规则 A——挂起提问态。seed = turn 入口快照
   * （request.hasPendingQuestion，agent 侧 questionChannel 现查）；turn 内 authorAnswer
   * candidate/write 清除（提问已答）。
   */
  hasPendingQuestion?: boolean;
  /**
   * MR-1 AC-01 规则 A：历史未答 ask_author（HTTP 车道 loop 每批反扫全史；桥按 turn 入口
   * 快照 seed + turn 内 aborted 答案累加——语义等价：缺口一旦存在，写类持续拒）。
   */
  historyHasUnansweredAskAuthor?: boolean;
  /**
   * MR-1 AC-01 规则 A：同批 ask_author 在途标记——set 于本地 ask_author await 前、clear 于
   * 归返/catch（mirror loop 批内 hasPendingQuestion 的 batchHasAskAuthor 并集口径：ask_author
   * 与写工具同批时写侧须拒，await 归返后按答案实况重判）。
   */
  turnAskAuthorPending?: boolean;
  /**
   * F-501（W1 风险③，research/w1-ask-author-bridge.md §1.7 修 A）：在途工具调用计数——
   * 管道 call 帧执行起止 ++/--。idle 清扫（sweepIdleSessions）对在途 >0 的记录跳过：
   * ask_author 挂起等作者提交是**合法长悬**（write_chapter 长链同族），30min 帧口径 TTL
   * 不得把在途回路当 idle 误杀（design §4-2「在途链不 touch 被误杀」原则的全窗推广）。
   * 释放路径不受影响：revoke/disposeAll/abortBridgeSession 照常可达（用户停止钮）。
   */
  inFlightCalls: number;
  /**
   * CR-09-25-…-1：在途计数的起始时戳（0→1 跳变时写、归零时清）——idle 清扫 dead-man
   * 硬顶（BRIDGE_SESSION_INFLIGHT_DEAD_MAN_MS）的判据。undefined 且 inFlightCalls > 0
   * （理论不可达的历史/异常态）按「首次观测即起表」处理，保证豁免恒有天花板。
   */
  inFlightSinceMs?: number;
  /**
   * CR-09-25-…-10：运行期通知发送器（收窄期工具拒绝等桥执行缝信号 → bridge-notice 事件
   * → UI 通知条）。装配缝同 emitChainEvent/emitChildEvent（attachBridgeRecordEventSenders
   * 按 getWin 在场挂）；缺席 → 不发（事件面降级，拒绝语义照旧回工具结果）。
   */
  emitNotice?: (notice: AgyBridgeNoticeData) => void;
  /**
   * G5 W2（2026-09-26）：shell → mcpServer 下行写缝——openSession 状态更新分支面变更时
   * 推 `{op:'face_update', face}` 帧（mcpServer 侧换 TOOLS + 出站 list_changed 通知）。
   * 装配 = 管道连接 handler 在 hello 成功时挂（后到连接覆盖前者；socket close 经 owner
   * 守卫清除——见 startPipeServer）；revoke/dispose 清除。缺席（mcpServer 未连/已死）→
   * 跳过推送：record 照常更新，respawn 冷启动面由 prepareHome 写入，闸层 gate 兜底
   * （拍板 2 降级继续）。推帧纯下行零确认依赖；写失败经 send 缝回调 warn 留痕
   * （CR-09-25-…-8 同款），不重试不抛。
   */
  pipeWriter?: (frame: Record<string, unknown>) => void;
}

/** mcpServer → shell 管道帧（行分隔 JSON；projectDir/sessionId 不上线——token 解析）。 */
export type BridgePipeFrame =
  | { op: 'hello'; token: string }
  | { op: 'call'; id: number; toolId: string; arguments?: unknown }
  | { op: 'present_result'; awaiting: boolean; summary?: string };

/**
 * 管道名派生（CR-2 安全形态）：入参是**不含 token 的不透明随机 id**——Windows 管道
 * 命名空间本机可枚举，token 绝不进管道名（枚举者只能拿到不可认证的管道端点，认证只经
 * hello 帧 token 比对）；mcpServer 侧管道名经 env 整串透传、零自派生，两侧天然同步。
 */
export function bridgePipeName(pipeId: string): string {
  if (process.platform === 'win32') return `\\\\.\\pipe\\closure-agy-bridge-${pipeId}`;
  if (process.platform === 'linux') return buildLinuxBridgeSocketPath(pipeId);
  return `/tmp/cl-agy-${createHash('sha256').update(pipeId).digest('hex').slice(0, 12)}.sock`;
}

/**
 * 单个工具调用的三道闸执行路径（§5.2——与 runLoop 派发段同一 toolPolicy 模块等价重建）：
 *   闸1 面外（会话注册面）拒 → MCP 错误结果；
 *   闸1b assertToolAllowed（会话权限档 + activeSkill 收窄预埋）拒 → 错误结果（文案原样回给
 *       模型，同 runLoop 语义）；
 *   闸2 normalizeWorkbenchWriteParameters：非 auto 档 diff 家族 autoApply 强制 false（suggest 恒走
 *       patch 人审的产品承诺在桥下不破）；
 *       （模型读结果重发即放行——载体从合成消息变工具结果文本，语义同源）；
 *   通过 → 本地工具分派（09-20 F17 W1，design §1.2）：agent 库 registry 本地件命中 →
 *       进程内 ToolContext 执行 `tool.execute(params, ctx)`（ctx 八字段同源基准
 *       loop.ts:497-507）；未命中 → handleToolExecute（统一通道——代理工具直达 shell
 *       handler，remoteToolProxy 不绕 registry 一圈）。G1 主缺口（write_chapter 面内但
 *       死在 shell handlers 无此 id 的 Unknown tool）由此解——工具本体单源，无平行实现。
 */
/**
 * A1/A8 + 终检轮（Blind#2/AA3-bridge）：桥车道 occurrence 执行序——per-(boot,sessionId)
 * Map 单增计数器。此前 per-record WeakMap 的缺口：record 对象重建（同会话新管道/桥重连/
 * 重建会话包装）即计数器归零 → 新执行复用旧序号 = 复用旧 occurrence key（伪复用旧结算
 * 结果 / 伪冲突）。计数器挂在 (boot,sessionId) 上：record 重建不归零（重置即身份伪造）。
 * boot 段 = 进程命名空间（同 agent 侧 lanes E8 语义）：宿主 occurrenceBootId 缺省时铸
 * 进程级随机 id 兜底——两进程必异 key 空间，不跨进程撞键。
 */
const bridgeToolCallSequences = new Map<string, number>();
let bridgeProcessBootId: string | null = null;
function bridgeBootId(): string {
  const host = getGatewayServices()?.occurrenceBootId;
  if (host !== undefined) return host;
  if (bridgeProcessBootId === null) bridgeProcessBootId = `proc:${randomUUID()}`;
  return bridgeProcessBootId;
}
function nextBridgeToolCallSeq(boot: string, sessionId: string): number {
  const key = `${boot}:${sessionId}`;
  const next = (bridgeToolCallSequences.get(key) ?? 0) + 1;
  bridgeToolCallSequences.set(key, next);
  return next;
}

function restoreSuspendedMethodologyOnRecord(record: BridgeSessionRecord): boolean {
  const suspended = record.suspendedMethodology;
  if (suspended === undefined) return false;
  record.suspendedMethodology = undefined;
  record.activeSkillName = suspended.name;
  record.activeSkillAllowedTools =
    suspended.allowedTools !== undefined ? [...suspended.allowedTools] : undefined;
  record.activeSkillKind = suspended.kind;
  record.activeSkillPermission = suspended.permission;
  record.activeSkillProduces = suspended.produces;
  record.answeredAskAuthorCount = suspended.answeredAskAuthorCount ?? 0;
  record.historyHasUnansweredAskAuthor = suspended.historyHasUnansweredAskAuthor === true;
  mergeActiveSkillToolsIntoBridgeFace(record, record.activeSkillAllowedTools);
  return true;
}

/**
 * Dynamically merge newly activated skill's `allowedTools` + auto-pinned skill tools into
 * `record.faceNames` / `record.face` so AGY ACP can invoke them in the same turn without
 * being blocked by Gate 1 (`!record.faceNames.has(toolId)`).
 *
 * Security invariants:
 * - Only genuinely registered public tools (`agentToolRegistry.getPublic(id)`) are eligible
 *   (excludes unknown IDs and all 38 retired legacy scattered read delegates).
 * - Still strictly enforces `assertToolAllowed`, `manifestQuarantineError`, and
 *   `externalToolScopeError` — never bypasses readonly/discussion/permission/scope gates.
 */
function mergeActiveSkillToolsIntoBridgeFace(
  record: BridgeSessionRecord,
  allowedTools: readonly string[] | undefined,
): void {
  const underlyingMethodologyKind = record.suspendedMethodology?.kind;
  const hasMethodologyLayer =
    record.activeSkillKind === 'methodology' || underlyingMethodologyKind === 'methodology';
  const autoPinned = hasMethodologyLayer
    ? BRIDGE_METHODOLOGY_AUTO_PINNED_TOOL_IDS
    : BRIDGE_ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS;
  const candidateIds = Array.from(new Set([...(allowedTools ?? []), ...autoPinned]));
  const addedEntries: BridgeToolFaceEntry[] = [];
  const addedNames: string[] = [];

  for (const candidateId of candidateIds) {
    if (record.faceNames.has(candidateId)) continue;
    const toolDef = agentToolRegistry.getPublic(candidateId);
    if (!toolDef) continue;
    if (manifestQuarantineError(candidateId) !== null) continue;
    if (externalToolScopeError(candidateId, record.projectDir) !== null) continue;
    try {
      assertToolAllowed({
        toolName: candidateId,
        sessionMode: record.permissionMode,
        ...(record.activeSkillAllowedTools !== undefined
          ? { activeSkillAllowedTools: record.activeSkillAllowedTools }
          : {}),
        ...(record.activeSkillKind !== undefined
          ? { activeSkillKind: record.activeSkillKind }
          : {}),
        ...(record.activeSkillPermission !== undefined
          ? { activeSkillPermission: record.activeSkillPermission }
          : {}),
        sessionRole: 'primary',
      });
    } catch {
      continue;
    }
    const built = buildBridgeFaceEntries([toolDef], {
      sessionMode: record.permissionMode,
      activeSkill: {
        ...(record.activeSkillAllowedTools !== undefined
          ? { allowedTools: record.activeSkillAllowedTools }
          : {}),
        ...(record.activeSkillKind !== undefined ? { kind: record.activeSkillKind } : {}),
        ...(underlyingMethodologyKind !== undefined ? { underlyingMethodologyKind } : {}),
        ...(record.activeSkillPermission !== undefined
          ? { permission: record.activeSkillPermission }
          : {}),
      },
    });
    const entry: BridgeToolFaceEntry = built[0] ?? {
      name: toolDef.id,
      description: toolDef.description,
      inputSchema: { type: 'object' },
    };
    addedEntries.push(entry);
    addedNames.push(candidateId);
  }

  if (addedNames.length === 0) return;
  record.face = [...record.face, ...addedEntries];
  record.faceNames = new Set([...record.faceNames, ...addedNames]);
  if (record.pipeWriter !== undefined) {
    record.pipeWriter({ op: 'face_update', face: record.face });
  }
}

/**
 * P0-3a（AGY 桥侧对齐）：回合结束时清理非 methodology active skill，确保单轮受限 skill
 * （如 search-boost-fast/complex 或带 allowed-tools 的自定义 skill）不跨轮锁死桥会话；
 * 若底层暂存了未结束的 methodology（`suspendedMethodology`），自动还原底层方法论（含其问答计数）；
 * `kind === 'methodology'` 多轮提问回路保持不受影响。
 */
export function clearBridgeNonMethodologyActiveSkill(record: BridgeSessionRecord): boolean {
  if (record.activeSkillKind === 'methodology') return false;
  if (restoreSuspendedMethodologyOnRecord(record)) {
    return true;
  }
  const hadSkillState =
    record.activeSkillName !== undefined ||
    record.activeSkillAllowedTools !== undefined ||
    record.activeSkillKind !== undefined ||
    record.activeSkillPermission !== undefined ||
    record.activeSkillProduces !== undefined;
  if (!hadSkillState) return false;
  record.activeSkillName = undefined;
  record.activeSkillAllowedTools = undefined;
  record.activeSkillKind = undefined;
  record.activeSkillPermission = undefined;
  record.activeSkillProduces = undefined;
  record.answeredAskAuthorCount = 0;
  record.historyHasUnansweredAskAuthor = false;
  return true;
}

export async function executeBridgeToolCall(
  record: BridgeSessionRecord,
  toolId: string,
  args: unknown,
): Promise<
  | { ok: true; output: string; metadata?: Record<string, unknown>; gate?: 'self-review' }
  | { ok: false; error: string; gate?: 'face' | 'policy' }
> {
  // CR-2（09-21 三层 CR）：pre-dispatch abort 检查——mirror loop.ts 执行前 cancel-stub
  // （loop.ts:511-525）。用户中止后管道里排队的 call 帧不再执行（防 post-abort 副作用：
  // write_chapter / dispatch_* 类长链在中止后仍会落盘/外派）。
  if (record.abortController.signal.aborted) {
    return { ok: false, error: '会话已被用户中止，本次工具调用不再执行' };
  }
  if (!record.faceNames.has(toolId)) {
    // CR-3（09-21 三层 CR，G4 收口）：闸拒绝同样留宿主日志——「模型调了、日志全零」
    // 取证盲区最常见类（面外拒绝此前零留痕）。
    logger.warn(
      { component: 'agy-bridge', sessionId: record.sessionId, tool: toolId },
      '[agy-bridge] 面外工具调用拒绝',
    );
    return { ok: false, error: `工具 ${toolId} 不在本次会话可用的工具面内`, gate: 'face' };
  }
  try {
    assertToolAllowed({
      toolName: toolId,
      sessionMode: record.permissionMode,
      // 09-20 F17 W1（design §1.4）：activeSkill 收窄——本地工具结果 metadata.activeSkill /
      // turn 入口快照（request.activeSkill）写入后由本闸收窄（同源 loop.ts:529-534）。
      // F-501：kind/permission 一并透传——methodology 活跃期 ask_author/end_methodology
      // 走 METHODOLOGY_ALWAYS_ALLOWED 豁免（D12 防死锁；缺 kind 时收窄会拒提问件 = 回路
      // 刚激活即死锁），permission 参与 stricterMode 与 runLoop 派发段对等。
      ...(record.activeSkillAllowedTools !== undefined
        ? { activeSkillAllowedTools: record.activeSkillAllowedTools }
        : {}),
      ...(record.activeSkillKind !== undefined ? { activeSkillKind: record.activeSkillKind } : {}),
      ...(record.activeSkillPermission !== undefined
        ? { activeSkillPermission: record.activeSkillPermission }
        : {}),
    });
  } catch (err) {
    // CR-09-25-…-10 护栏②：收窄期拒绝分流——allowedTools 白名单在位且被拒工具不在其内
    //（豁免件不可能进此分支：豁免命中时 assertToolAllowed 根本不抛）= 收窄型拒绝，而非
    // 档位型。面按 turn 装配而收窄 mid-turn 生效（skill 工具执行改写 record 三键），
    // 冻结面上「可见但将被拒」的调用最烧预算——给模型可行动的人话文案（列出白名单 +
    // 出路）+ 桥 notice（UI 可见，降预算燃烧；spec 工具描述说人话纪律）。
    const whitelist = record.activeSkillAllowedTools;
    if (whitelist !== undefined && !whitelist.includes(toolId)) {
      logger.warn(
        { component: 'agy-bridge', sessionId: record.sessionId, tool: toolId },
        `[agy-bridge] 收窄期工具拒绝：${toolId} 不在当前 skill 白名单内`,
      );
      record.emitNotice?.({ notice: 'skill-narrow-denied', toolName: toolId });
      return {
        ok: false,
        gate: 'policy',
        error:
          `当前生效的 skill 把可用工具收窄了：「${toolId}」不在它的白名单内，这次调用没有执行。` +
          `白名单内现在可用：${whitelist.join('、')}（skill / skill 资源三件 / 提问回路件与六大只读门面按规则另行放行）。` +
          '如需切换到另一个 skill 可直接调用 skill({ name })（无需先退出当前 skill）；若需退出当前 skill 恢复常规全量工具再调用此工具，可调用 end_methodology；不要原样重试本调用。',
      };
    }
    // CR-3（09-21 三层 CR）：权限闸拒绝留痕。
    logger.warn(
      { component: 'agy-bridge', sessionId: record.sessionId, tool: toolId },
      `[agy-bridge] 权限闸拒绝：${err instanceof Error ? err.message : String(err)}`,
    );
    return { ok: false, error: err instanceof Error ? err.message : String(err), gate: 'policy' };
  }
  // ── MR-1 AC-02（gateway 检疫门）：未知/未登记工具检疫——manifestQuarantineError 与
  // HTTP 车道（pipeline.ts / lanes.ts）同一单源判据。legacy 档返回 null = 零行为变化
  //（缺省装配即旧行为）；compat/enforce 档下 builtin 已知集外的 id（外部 MCP 伪 builtin
  // 名 / shell 注册表漂移 id）不再借面内命中获得执行。嵌套叶（write_chapter 整链 /
  // dispatch_* 子代理）经本地工具 executeVmToolCall/executeChainToolCall 同门复核。
  const quarantine = manifestQuarantineError(toolId);
  if (quarantine !== null) {
    logger.warn(
      { component: 'agy-bridge', sessionId: record.sessionId, tool: toolId },
      '[agy-bridge] 检疫拒绝：无已登记能力 manifest 的未知工具，拦截执行',
    );
    return { ok: false, gate: 'policy', error: quarantine };
  }
  // ── MR-1 AC-02 follow-up（外部 manifest scope 门）：已登记外部件的登记 binding 必须
  // 匹配当前桥会话项目（record.projectDir）——跨项目拒 / allowedScope='project' 不可证
  // fail-closed 拒。与 HTTP 车道（pipeline.ts）同一单源判据；legacy 档 null = 零行为变化。
  const scopeError = externalToolScopeError(toolId, record.projectDir);
  if (scopeError !== null) {
    logger.warn(
      {
        component: 'agy-bridge',
        sessionId: record.sessionId,
        tool: toolId,
        projectDir: record.projectDir,
      },
      '[agy-bridge] scope 拒绝：外部工具登记 scope 与当前项目不匹配，拦截执行',
    );
    return { ok: false, gate: 'policy', error: scopeError };
  }
  // ── MR-1 check 第三轮补 + B7/F09 修复轮（外部 manifest 确认门）：原前置确认门移至
  // tier 强制之后的 runExternalConfirmationGate（见下方 enforced 段）——绑定 invocation
  // 的确认必须先有最终有效参数与 occurrence 身份（未绑定批准字串不得授权）。

  // ── P0-2：叠加层禁绕过底层方法论三道写门（Rule A / R8 / Rule B）──
  // 当底层存在挂起 methodology 时，Rule A 与 R8 同样读取底层方法论的未答/已答计数；
  // 只有底层方法论满足 >= 1 次已答且无未答提问时，叠加层合法白名单内的写工具才放行。
  const suspendedMethodology =
    record.activeSkillKind !== 'methodology' && record.suspendedMethodology?.kind === 'methodology'
      ? record.suspendedMethodology
      : undefined;
  const effectiveHistoryHasUnanswered =
    suspendedMethodology !== undefined
      ? suspendedMethodology.historyHasUnansweredAskAuthor === true
      : record.historyHasUnansweredAskAuthor === true;
  const effectiveAnsweredAskAuthorCount =
    suspendedMethodology !== undefined
      ? (suspendedMethodology.answeredAskAuthorCount ?? 0)
      : (record.answeredAskAuthorCount ?? 0);

  // ── MR-1 AC-01 规则 A（execution-path-audit 桥缺口）：methodology 活跃（含挂起底层）+ （挂起提问 ∨
  // 历史未答 ask_author）→ 写类/spawn 拒。判定纯函数与 HTTP 车道同源（toolPolicy
  // shouldBlockWriteForPendingQuestion——pipeline.ts A 闸对拍）。
  if (
    shouldBlockWriteForPendingQuestion({
      toolName: toolId,
      hasPendingQuestion:
        record.hasPendingQuestion === true || record.turnAskAuthorPending === true,
      historyHasUnansweredAskAuthor: effectiveHistoryHasUnanswered,
      activeSkillKind: record.activeSkillKind,
      underlyingMethodologyKind: suspendedMethodology?.kind,
    })
  ) {
    logger.warn(
      { component: 'agy-bridge', sessionId: record.sessionId, tool: toolId },
      '[agy-bridge] 规则A拒绝：存在未答提问（挂起/历史缺口），写类/spawn 调用拦截',
    );
    return { ok: false, gate: 'policy', error: PENDING_QUESTION_WRITE_BLOCK_MESSAGE };
  }
  // ── R8 时序闸（AC9，2026-09-25 拍板「明显违反流程直接拦」）：methodology 活跃（含挂起底层）+ 设计词表
  // produces + 本轮已答 0 问 → 写类工具拒（先问后写）。
  if (
    shouldBlockWriteBeforeFirstAnswer({
      toolName: toolId,
      activeSkillKind: record.activeSkillKind,
      activeSkillProduces: record.activeSkillProduces,
      answeredAskAuthorCount: effectiveAnsweredAskAuthorCount,
      underlyingMethodologyKind: suspendedMethodology?.kind,
      underlyingMethodologyProduces: suspendedMethodology?.produces,
    })
  ) {
    logger.warn(
      { component: 'agy-bridge', sessionId: record.sessionId, tool: toolId },
      '[agy-bridge] 时序闸拒绝：方法论提问回路未开始（本轮已答 0 问），写类调用拦截',
    );
    return { ok: false, gate: 'policy', error: FIRST_QUESTION_WRITE_BLOCK_MESSAGE };
  }
  // ── MR-1 AC-01 规则 B（execution-path-audit 桥缺口）：methodology 活跃（含无白名单叠加层下的挂起底层）+ produces 路由
  // 声明 → 写类工具不在 produces 路由内拒。
  if (
    shouldBlockWriteForMethodologyRoute({
      toolName: toolId,
      activeSkillKind: record.activeSkillKind,
      activeSkillProduces: record.activeSkillProduces,
      underlyingMethodologyKind: suspendedMethodology?.kind,
      underlyingMethodologyProduces: suspendedMethodology?.produces,
      activeSkillAllowedTools: record.activeSkillAllowedTools,
    })
  ) {
    const effectiveProduces = record.activeSkillProduces ?? suspendedMethodology?.produces ?? '';
    logger.warn(
      { component: 'agy-bridge', sessionId: record.sessionId, tool: toolId },
      '[agy-bridge] 规则B拒绝：写类工具不在 produces 路由内',
    );
    return {
      ok: false,
      gate: 'policy',
      error: methodologyRouteBlockMessage(toolId, effectiveProduces),
    };
  }
  // CR-09-25-…-10 护栏①：end 后同 turn 再入 ask_author 拒绝——面按 turn 装配（methodology
  // 活跃期入面），turn 内 end_methodology / skill 重载即改写 record.activeSkillKind；执行
  // 时点 kind 已非 methodology 而冻结面仍含本件 = 可见性门的说谎窗口。此处按执行时点状态
  // 补闸（与 filterToolsForPolicy 同判据同向：methodology 不在 = 拒），HTTP 车道无此面冻结
  // 形态（runLoop 工具表跨 turn 重装配），故为本桥侧对等补强而非分叉。

  const params = (
    args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {}
  ) as Record<string, unknown>;
  // 闸2 第四参（F-501 check 批补，mirror loop.ts:653）：activeSkill permission 参与
  // stricterMode——skill permission 严于会话档时 diff 家族 autoApply 同样强制 false。缺此参
  // = readonly-permission skill 活跃期桥车道 diff 件仍可 autoApply 自审后直写（HTTP 车道走
  // patch 人审）——权限收紧在桥闸失配的对等缺口。
  const enforced = normalizeWorkbenchWriteParameters(
    toolId,
    params,
    record.permissionMode,
    record.activeSkillPermission,
  ) as Record<string, unknown>;

  // ── B7/F09 + A1/A8（MR-1 修复轮）：occurrence 身份 + 外部确认门（绑定本次 invocation；
  // tier 后最终有效参数进 canonical args hash）。桥车道无 provider callId——per-(boot,
  // sessionId) 执行序即 occurrence 身份（进程内管道帧无重投递，新执行必新序；record 重建
  // 不归零、跨进程经 boot 段隔离——见 nextBridgeToolCallSeq 头注）。非外部件 / 无确认
  // 要求件零开销直过。
  const bridgeBoot = bridgeBootId();
  const bridgeOccurrenceKey = `bridge:boot:${bridgeBoot}:${record.sessionId}:${nextBridgeToolCallSeq(bridgeBoot, record.sessionId)}`;
  const confirmationGate = await runExternalConfirmationGate({
    toolId,
    origin: 'model',
    ctx: {
      sessionId: record.sessionId,
      projectPath: record.projectDir,
      abort: record.abortController.signal,
    },
    params: enforced,
    occurrenceKey: bridgeOccurrenceKey,
  });
  if (confirmationGate.result !== undefined) {
    // occurrence 复用（durable 结果投影）/ 冲突·在途（error-as-data）——handler 不执行。
    return {
      ok: true,
      output: confirmationGate.result.output,
      ...(confirmationGate.result.metadata !== undefined
        ? { metadata: confirmationGate.result.metadata }
        : {}),
    };
  }
  if (confirmationGate.denied !== undefined) {
    logger.warn(
      {
        component: 'agy-bridge',
        sessionId: record.sessionId,
        tool: toolId,
        projectDir: record.projectDir,
      },
      '[agy-bridge] 确认门拒绝：外部工具确认决定未批准/不可用，拦截执行（invocation not started）',
    );
    return { ok: false, gate: 'policy', error: confirmationGate.denied };
  }

  // ── 09-20 F17 W1：本地工具分派（design §1.2/§1.3）──
  const localTool = getLocalToolDefinition(toolId);
  if (localTool !== undefined) {
    // idle 续活（design §4-2）：本地工具执行起止各 touch 一次——write_chapter 整链可远超
    // 30min，链内事件不经管道（帧口径活动），不 touch 会被 idle 清扫误杀在途链。
    record.lastActivityAt = Date.now();
    try {
      let skillExecutor: SkillExecutorRef | undefined;
      try {
        skillExecutor = record.agentRuntime?.();
      } catch (err) {
        // CR-4（09-21 三层 CR）：吞错不再静默——装配竞态降级也留痕（与 G4 纪律一致）。
        logger.warn(
          { component: 'agy-bridge', sessionId: record.sessionId },
          `[agy-bridge] agentRuntime 取件失败，skillExecutor 省略：${err instanceof Error ? err.message : String(err)}`,
        );
        skillExecutor = undefined;
      }
      const ctx: ToolContext = {
        sessionId: record.sessionId,
        projectPath: record.projectDir,
        abort: record.abortController.signal,
        ...(skillExecutor !== undefined ? { skillExecutor } : {}),
        // F-501：提问通道经 SkillExecutorRef 窄面注入（runtime facade 单源实例）——桥车道
        // ask_author 与 leader runLoop 车道同通道（register 挂起 → question_pending 事件 →
        // UI 提问卡 → resolveQuestion IPC 解挂回灌）。runtime 未注入/未装配 → 缺省，工具
        // graceful 降级文案（mirror skillExecutor? 语义）。
        ...(skillExecutor?.questionChannel !== undefined
          ? { questionChannel: skillExecutor.questionChannel }
          : {}),
        spawnDepth: 0,
        ...(record.emitChainEvent !== undefined ? { emitChainEvent: record.emitChainEvent } : {}),
        ...(record.emitChildEvent !== undefined ? { emitChildEvent: record.emitChildEvent } : {}),
        // emitConfirmation: undefined——skill 工具加载路径零确认语义；confirm_required 通道
        // 如未来需要，随专门批次接入（F17 时代判据已由 F-501 复核：skill 加载无 confirm）。
      };
      // MR-1 AC-01 规则 A：同批 ask_author 在途标记——await 前置位（mirror loop 批内
      // batchHasAskAuthor 并集口径：ask_author 与写工具同批时写侧须拒）。
      if (toolId === 'ask_author') record.turnAskAuthorPending = true;
      // MR-1 check 第三轮：桥车道本地件分派同样收敛进统一执行核心（executeGrantedTool）
      // ——与模型/VM/链车道同 Lane。durableMode≠off 时效果前后记账（intent/settle、
      // resource claims）不再只在 leader 车道存在（PRD AC-01「现有 loop、桥接工具及后续
      // 新入口经过同一个执行入口」+ AC-04 intent 记账跨车道一致）；未装配服务 /
      // durableMode=off 时 executeGrantedTool 纯透传，行为字节级不变。
      const result = await executeGrantedTool({
        tool: localTool,
        toolId,
        params: enforced,
        ctx,
        origin: 'model',
        occurrenceKey: bridgeOccurrenceKey,
        ...(confirmationGate.begunInvocationId !== undefined
          ? { begunInvocationId: confirmationGate.begunInvocationId }
          : {}),
      });
      // 归返即清（后继判定走下方答案实况：candidate/write 清挂起 / aborted 记缺口）。
      record.turnAskAuthorPending = false;
      record.lastActivityAt = Date.now();
      // R8 时序闸：ask_author 结果即「作者已答」事实发生点——candidate/write（非 aborted）
      // 逐次自增本轮已答计数。计数域 = 当前 skill 轮（与 agent 侧 countAnsweredAskAuthors
      // 反扫同域）：下方 skill 重新装载 = 新轮清零；end 清 kind 后闸 kind 守卫短路，计数随
      // end 一并清零（滞留值无害但不清 = 记录态说谎）。
      if (toolId === 'ask_author') {
        const answerKind = (result.metadata as { authorAnswer?: { kind?: unknown } } | undefined)
          ?.authorAnswer?.kind;
        if (answerKind === 'candidate' || answerKind === 'write') {
          record.answeredAskAuthorCount = (record.answeredAskAuthorCount ?? 0) + 1;
          // MR-1 AC-01 规则 A：作者已答 → 挂起提问态清除（注册已解挂，写类放行——
          // mirror questionChannel resolve 后 hasPending=false 的 loop 每批现查语义）。
          record.hasPendingQuestion = false;
        } else if (answerKind === 'aborted') {
          // 中止是「放弃」非「跳过」（methodologyDiscipline hasUnansweredAskAuthor 同口径）：
          // 注册解挂（挂起清）但答案缺口留存（gap 置位——本 turn 写类持续拒）。
          record.hasPendingQuestion = false;
          record.historyHasUnansweredAskAuthor = true;
        }
      }
      // activeSkill 双层会话态同步（methodology 持久层 + non-methodology 单轮叠加层 + 动态 faceNames 合流）：
      // - activeSkillEnd：若当前为非方法论叠加层且存在挂起方法论 → 还原底层方法论（含其问答计数）；
      //   否则（退出方法论本身或无底层挂起方法论）→ 清空全部 activeSkill 与挂起槽；优先于同批 activeSkill。
      // - nextActiveSkill：
      //   - kind === 'methodology'：平滑切换进新方法论，清空挂起槽与计数；
      //   - kind !== 'methodology'：若当前活跃为方法论则暂存进 suspendedMethodology（连切多个非方法论
      //     overlay 时保留已暂存的方法论），随后应用新 overlay。
      // - 每次切换/还原后动态将新 activeSkill.allowedTools 与 auto-pinned 三件补齐进 record.faceNames / face
      //   （仅限公有 registry 合法工具且不绕过安全/只读/权限门禁），避免同轮后续调用被 Gate 1 误拦。
      let finalOutput = result.output;
      let finalMetadata = result.metadata;
      if (result.metadata !== undefined && isActiveSkillEndMetadata(result.metadata)) {
        // P1-5: 以桥内实时双层状态为准规范化 `end_methodology` 的 `exitedKind` 与提示文案，
        // 避免同轮刚叠加载 overlay 后因底层 session.messages 尚未同步而误返 `exitedKind: 'methodology'` 或清空挂起方法论。
        const prevMeta = result.metadata as { summary?: unknown; artifacts?: unknown };
        const summary =
          typeof prevMeta.summary === 'string' && prevMeta.summary.trim()
            ? prevMeta.summary.trim()
            : undefined;
        const artifacts = Array.isArray(prevMeta.artifacts)
          ? prevMeta.artifacts.filter(
              (item): item is string => typeof item === 'string' && item.trim().length > 0,
            )
          : undefined;
        const isOverlayOverMethodology =
          record.activeSkillKind !== 'methodology' && record.suspendedMethodology !== undefined;
        const isStandaloneOverlay =
          !isOverlayOverMethodology &&
          record.activeSkillKind !== 'methodology' &&
          (record.activeSkillName !== undefined ||
            record.activeSkillAllowedTools !== undefined ||
            record.activeSkillPermission !== undefined ||
            record.activeSkillProduces !== undefined);
        if (isOverlayOverMethodology) {
          const overlayName = record.activeSkillName;
          const restoredName = record.suspendedMethodology!.name;
          restoreSuspendedMethodologyOnRecord(record);
          const overlayLabel = overlayName ? `「${overlayName}」` : '';
          const methodLabel = restoredName ? `「${restoredName}」` : '';
          finalOutput =
            `已退出临时叠加层技能${overlayLabel}，并自动恢复底层方法论${methodLabel}及其原问答进度与落盘约束` +
            '（注意：会话尚未回到普通自由对话模式；如需退出底层方法论本身，请再次调用 end_methodology）。';
          finalMetadata = {
            activeSkillEnd: true,
            exitedKind: 'overlay',
            ...(overlayName ? { exitedSkillName: overlayName } : {}),
            ...(restoredName ? { restoredMethodology: restoredName } : {}),
            ...(summary !== undefined ? { summary } : {}),
            ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
          };
        } else if (isStandaloneOverlay) {
          const overlayName = record.activeSkillName;
          record.suspendedMethodology = undefined;
          record.activeSkillName = undefined;
          record.activeSkillAllowedTools = undefined;
          record.activeSkillKind = undefined;
          record.activeSkillPermission = undefined;
          record.activeSkillProduces = undefined;
          record.answeredAskAuthorCount = 0;
          record.historyHasUnansweredAskAuthor = false;
          const overlayLabel = overlayName ? `「${overlayName}」` : '';
          finalOutput = `已退出临时叠加层技能${overlayLabel}：当前无挂起底层方法论，本会话回到普通对话模式，技能限制已解除。`;
          finalMetadata = {
            activeSkillEnd: true,
            exitedKind: 'overlay',
            ...(overlayName ? { exitedSkillName: overlayName } : {}),
            ...(summary !== undefined ? { summary } : {}),
            ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
          };
        } else {
          const methodName = record.activeSkillName;
          record.suspendedMethodology = undefined;
          record.activeSkillName = undefined;
          record.activeSkillAllowedTools = undefined;
          record.activeSkillKind = undefined;
          record.activeSkillPermission = undefined;
          record.activeSkillProduces = undefined;
          record.answeredAskAuthorCount = 0;
          record.historyHasUnansweredAskAuthor = false;
          const methodLabel = methodName ? `（${methodName}）` : '';
          finalOutput = `当前技能/方法论提问回路${methodLabel}已结束：本会话回到普通对话模式，技能限制与提问义务已解除。`;
          finalMetadata = {
            activeSkillEnd: true,
            exitedKind: 'methodology',
            ...(methodName ? { exitedSkillName: methodName } : {}),
            ...(summary !== undefined ? { summary } : {}),
            ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
          };
        }
      } else {
        // CR-09-25-…-2：与 loop.ts mid-run 消费单源对齐——readActiveSkillMetadata（agent 包根导出）
        // 负责归一；无条件整组覆写防旧值滞留。
        const nextActiveSkill = readActiveSkillMetadata(result.metadata);
        if (nextActiveSkill) {
          if (nextActiveSkill.kind === 'methodology') {
            record.suspendedMethodology = undefined;
          } else if (record.activeSkillKind === 'methodology') {
            record.suspendedMethodology = {
              ...(record.activeSkillName !== undefined ? { name: record.activeSkillName } : {}),
              ...(record.activeSkillAllowedTools !== undefined
                ? { allowedTools: [...record.activeSkillAllowedTools] }
                : {}),
              kind: 'methodology',
              ...(record.activeSkillPermission !== undefined
                ? { permission: record.activeSkillPermission }
                : {}),
              ...(record.activeSkillProduces !== undefined
                ? { produces: record.activeSkillProduces }
                : {}),
              answeredAskAuthorCount: record.answeredAskAuthorCount ?? 0,
              historyHasUnansweredAskAuthor: record.historyHasUnansweredAskAuthor === true,
            };
          }
          record.activeSkillName = nextActiveSkill.name;
          record.activeSkillAllowedTools = nextActiveSkill.allowedTools;
          record.activeSkillPermission = nextActiveSkill.permission;
          record.activeSkillKind = nextActiveSkill.kind;
          record.activeSkillProduces = nextActiveSkill.produces;
          record.answeredAskAuthorCount = 0; // 新 skill 轮：已答计数归零（计数域 = 当前轮）
          // MR-1 AC-01 规则 A：新轮缺口清零（agent 侧反扫遇装载信号即停——跨轮旧缺口不
          // 拦新一轮）；挂起提问态不清（questionChannel 是会话级通道态非轮域，loop 每批
          // 现查同值）。
          record.historyHasUnansweredAskAuthor = false;
          mergeActiveSkillToolsIntoBridgeFace(record, nextActiveSkill.allowedTools);
        }
      }
      // presentResult 的 metadata 不消费：协议层 notePresentResult
      //（bridgeTurn 流事件 + 管道通知帧双源）已覆盖（已文档化差异 design §7-1）。
      return {
        ok: true,
        output: finalOutput,
        ...(finalMetadata !== undefined ? { metadata: finalMetadata } : {}),
      };
    } catch (err) {
      // MR-1 AC-01 规则 A：在途标记随异常路径一并清（后继调用按答案实况重判，不悬挂）。
      record.turnAskAuthorPending = false;
      const error = err instanceof Error ? err.message : String(err);
      // G4：现状只把错误回模型零落日志——「Unknown tool 与 write_chapter 双零」取证盲区
      // 成因之一。本地分支与 shell 分支统一 warn 留痕。
      logger.warn(
        { component: 'agy-bridge', sessionId: record.sessionId, tool: toolId },
        `[agy-bridge] 本地工具执行失败：${error}`,
      );
      return { ok: false, error };
    }
  }

  try {
    // MR-1 check 第三轮：shell handler 分派同经统一执行核心（remote proxy 件在 leader
    // 车道本就经 executeGrantedTool 记账——桥车道此前裸调 handleToolExecute，同工具跨
    // 车道记账不一致）。makeAdhocProxyTool 包装（参数宽容透传，execute 委托
    // handleToolExecute——ToolExecuteResponse 与 ToolResult 结构同形）；原参数/中止/
    // projectDir 语义不变；未装配服务 / durableMode=off 时为纯透传。
    const shellHandlerTool = makeAdhocProxyTool({
      id: toolId,
      description: `shell handler:${toolId}`,
      // passthrough 件运行时透传的就是 enforced 记录——unknown → Record 收窄在包装点；
      // 绝不伪造 nativeTurnReference，仅当外部授权 ctx 真实持有时透传给 handleToolExecute。
      execute: (params, ctx) =>
        withRetrievalQuerySession(() =>
          handleToolExecute({
            toolId,
            params: params as Record<string, unknown>,
            projectDir: ctx.projectPath,
            sessionId: ctx.sessionId,
            abort: ctx.abort,
            ...(ctx.nativeTurnReference !== undefined
              ? { nativeTurnReference: ctx.nativeTurnReference }
              : {}),
          }),
        ),
    });
    const result = await executeGrantedTool({
      tool: shellHandlerTool,
      toolId,
      params: enforced,
      ctx: {
        sessionId: record.sessionId,
        projectPath: record.projectDir,
        abort: record.abortController.signal,
      },
      origin: 'model',
      occurrenceKey: bridgeOccurrenceKey,
      ...(confirmationGate.begunInvocationId !== undefined
        ? { begunInvocationId: confirmationGate.begunInvocationId }
        : {}),
    });
    return { ok: true, output: result.output, metadata: result.metadata };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    // G4：同上——shell 执行路径失败也留痕（此前 Unknown tool 类调用零日志）。
    logger.warn(
      { component: 'agy-bridge', sessionId: record.sessionId, tool: toolId },
      `[agy-bridge] 工具执行失败：${error}`,
    );
    return { ok: false, error };
  }
}

// Opaque actual-instance provenance. No caller can manufacture this from a
// pipe string, consent, token alone or a foreign registry session.
const nativeLaunchPipes = new Map<string, { record: BridgeSessionRecord }>();

export type AgyBridgeSessionOpenInput = BridgeSessionOpenInput & {
  transport?: 'pipe' | 'http';
};

export interface AgyBridgeRegistry {
  /**
   * 幂等 per sessionId，三分支（G5 W2，复审 F1 方向 2 拍板）：
   * ① 完全相同输入 → 复用管道/token；
   * ② 状态变更（permissionMode ∨ face 变、projectDir 不变）→ record 就地更新 + 面变更经
   *    pipeWriter 推 face_update 帧——**不重建**（权限 enforcement 在闸层执行时点读
   *    record.permissionMode，收紧即时生效；面为 best-effort 推送——通知丢失/未确认窗内
   *    模型持旧面，闸层兜底，降级不腐坏）；
   * ③ projectDir 变更（唯一 identity 项——会话期无变更通道，纯理论路径）→ CR-6 revoke
   *    重建（关旧管道 + 新 token，绝不静默沿用旧项目归属）。
   * aborted 控制器重建语义 ①② 共用（spec vendor-integration 钉死项——复用即检测重建，
   * abort 只取消在途执行不毒化余下生命周期）。
   */
  openSession(input: AgyBridgeSessionOpenInput): { pipeName: string; token: string };
  getSession(sessionId: string): BridgeSessionRecord | undefined;
  getByToken(token: string): BridgeSessionRecord | undefined;
  activeSessions(): BridgeSessionRecord[];
  /** 记录 present_result（mcpServer 桥原生通知——流事件为 belt，双源以先到为准）。 */
  recordPresentResult(sessionId: string, awaiting: boolean, summary?: string): void;
  revokeSession(sessionId: string): boolean;
  disposeAll(): void;
}

/**
 * 桥会话 idle 回收阈值（CR-7：无任何帧活动即关管道 + 出表；默认 30min）。
 * UI 提示文案镜像此值（「关闭工具桥」被活动会话拦下时如实说明释放条件）：
 * `apps/desktop/client/ui/src/features/model-settings/AgyBridgeSection.tsx` 的
 * BRIDGE_SESSION_IDLE_TTL_MINUTES——改此值须两处同步校准（R11）。
 */
export const BRIDGE_SESSION_IDLE_TTL_MS = 30 * 60_000;
/** 桥会话 idle 清扫间隔（默认 60s）。 */
export const BRIDGE_SESSION_SWEEP_INTERVAL_MS = 60_000;

/**
 * 在途豁免的 dead-man 硬顶（CR-09-25-…-1）：inFlightCalls > 0 的记录豁免帧口径 idle 清扫
 * （ask_author 挂起/长链合法长悬），但豁免**不许无天花板**——计数泄漏（增量后执行路径
 * 永不 finally）会让 record 永久免扫成慢泄漏。自首帧在途起超过本值的会话，清扫照常回收
 *（revoke → abort 信号贯通 → 挂起的 ask_author promise 以 aborted 解挂，不悬挂）。
 * 24h = 远超合法长悬上限（作者挂机过夜量级），只捕泄漏形态。
 */
export const BRIDGE_SESSION_INFLIGHT_DEAD_MAN_MS = 24 * 60 * 60_000;

export interface AgyBridgeRegistryOptions {
  warn?: (message: string) => void;
  /** 状态更新分支留痕缝（G5 W2；缺省 logger.info——info 级：换面/换档是流程事件非失败）。 */
  info?: (message: string) => void;
  /** idle 回收 TTL / 清扫间隔（测试注入）。 */
  idleTtlMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => { clear(): void };
  /** 测试缝：替身执行路径（缺省真三道闸 executeBridgeToolCall——CR-8 reject 路径注入用）。 */
  executeCall?: typeof executeBridgeToolCall;
}

export function createAgyBridgeRegistry(opts: AgyBridgeRegistryOptions = {}): AgyBridgeRegistry {
  const warn =
    opts.warn ?? ((message: string) => logger.warn({ component: 'agy-bridge' }, message));
  const info =
    opts.info ?? ((message: string) => logger.info({ component: 'agy-bridge' }, message));
  const now = opts.now ?? ((): number => Date.now());
  const setTimer =
    opts.setTimer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return { clear: (): void => clearTimeout(t) };
    });
  const idleTtlMs = opts.idleTtlMs ?? BRIDGE_SESSION_IDLE_TTL_MS;
  const sweepIntervalMs = opts.sweepIntervalMs ?? BRIDGE_SESSION_SWEEP_INTERVAL_MS;
  const executeCall = opts.executeCall ?? executeBridgeToolCall;
  const bySessionId = new Map<string, BridgeSessionRecord>();
  const byToken = new Map<string, BridgeSessionRecord>();
  // G5 W2：pipeWriter 的当前持有连接（owner 守卫比对用——socket 躯干身份；mirror CR-9
  // callOwner 模式，复审 F7）。WeakMap 键 = record（revoke 重建产新对象，天然分代）。
  const pipeOwners = new WeakMap<BridgeSessionRecord, net.Socket>();
  let callSeq = 0;
  let sweeper: { clear(): void } | undefined;

  const touchActivity = (record: BridgeSessionRecord): void => {
    record.lastActivityAt = now();
  };

  const startPipeServer = (record: BridgeSessionRecord): net.Server => {
    const server = net.createServer((socket) => {
      let buffer = '';
      let greeted = false;
      const send = (frame: Record<string, unknown>): void => {
        // CR-09-25-…-8：写失败显式 warn（此前静默吞）——turn 边界竞态形态：agy 进程刚被
        // 超时杀掉/管道已关的瞬间 ask_author 解挂，答案帧写向亡管道丢失而日志全零（取证
        // 盲区）。回调错误如实落日志（含 op 与工具结果 id 可辨），不改变回程语义。
        socket.write(`${JSON.stringify(frame)}\n`, (err) => {
          if (err) {
            warn(
              `[agy-bridge] 管道帧写入失败（session=${record.sessionId}, op=${String(frame.op)}, id=${String(frame.id ?? '')}）：${err.message}——结果未送达 agy（桥进程可能已退出或管道已关闭）`,
            );
          }
        });
      };
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (!line.trim()) continue;
          let frame: BridgePipeFrame;
          try {
            frame = JSON.parse(line) as BridgePipeFrame;
          } catch {
            warn(`[agy-bridge] 坏管道帧忽略（session=${record.sessionId}）`);
            continue;
          }
          if (
            frame === null ||
            typeof frame !== 'object' ||
            typeof (frame as { op?: unknown }).op !== 'string'
          )
            continue;
          if ((frame as { op: string }).op === 'hello') {
            if ((frame as { token?: unknown }).token !== record.token) {
              send({ op: 'welcome', ok: false, error: 'token mismatch' });
              socket.destroy();
              return;
            }
            touchActivity(record);
            greeted = true;
            // G5 W2：hello 成功挂下行写缝（face_update 推帧用）。后到连接覆盖前者（单写缝
            // 语义）；被覆盖旧 socket 迟到 close 不清后继——owner 守卫见下方 'close' 监听
            //（mirror CR-9 callOwner 模式，复审 F7）。
            record.pipeWriter = send;
            pipeOwners.set(record, socket);
            send({ op: 'welcome', ok: true });
            return;
          }
          if (!greeted) {
            // 握手前的任何业务帧 = 未鉴权——拒绝并断连（token 不外泄路径）。
            socket.destroy();
            return;
          }
          if ((frame as { op: string }).op === 'present_result') {
            if (record.nativeOnly) {
              warn('[agy-bridge] native turn refused legacy present_result notification');
              return;
            }
            const f = frame as Extract<BridgePipeFrame, { op: 'present_result' }>;
            touchActivity(record);
            registry.recordPresentResult(
              record.sessionId,
              f.awaiting === true,
              typeof f.summary === 'string' ? f.summary : undefined,
            );
            return; // 通知帧无回执（流事件 belt + 记录即达）
          }
          if ((frame as { op: string }).op === 'call') {
            const f = frame as Extract<BridgePipeFrame, { op: 'call' }>;
            const id = f.id;
            touchActivity(record);
            // F-501（W1 风险③修 A）：在途计数 +1——idle 清扫对在途记录跳过（ask_author
            // 挂起等作者提交不产生帧活动，30min 帧口径 TTL 不得误杀在途回路）。
            // CR-09-25-…-1：0→1 跳变记起始时戳（dead-man 硬顶判据，registry 注入时钟同源）。
            if (record.inFlightCalls === 0) record.inFlightSinceMs = now();
            record.inFlightCalls += 1;
            const dispatched = record.nativeDispatch
              ? record.nativeDispatch(String(id), f.toolId, f.arguments)
              : record.nativeOnly
                ? Promise.resolve({
                    ok: false as const,
                    error: 'native CLI turn is no longer admitted',
                  })
                : executeCall(record, f.toolId, f.arguments);
            void dispatched
              .then((result) => {
                if (
                  record.nativeOnly &&
                  (!record.nativeDispatch || record.abortController.signal.aborted)
                )
                  return;
                const rec: BridgeCallRecord = {
                  id: ++callSeq,
                  toolId: f.toolId,
                  ...(f.arguments !== undefined ? { arguments: f.arguments } : {}),
                  ok: result.ok,
                  ...(result.ok ? { output: result.output } : { error: result.error }),
                  ...(result.ok && result.metadata !== undefined
                    ? { metadata: result.metadata }
                    : {}),
                  ...('gate' in result &&
                  (result.gate === 'face' ||
                    result.gate === 'policy' ||
                    result.gate === 'self-review')
                    ? { gate: result.gate }
                    : {}),
                  at: Date.now(),
                };
                record.callRecords.push(rec);
                if (record.callRecords.length > MAX_CALL_RECORDS) {
                  record.callRecords.splice(0, record.callRecords.length - MAX_CALL_RECORDS);
                }
                // W4 live 持久化钩子：管道 result 回来即通知 turn 生产包装（finally 清除）。
                record.callListener?.(rec);
                if (result.ok) {
                  send({
                    op: 'result',
                    id,
                    ok: true,
                    output: result.output,
                    ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
                    ...('content' in result && result.content ? { content: result.content } : {}),
                  });
                } else {
                  send({ op: 'result', id, ok: false, error: result.error });
                }
              })
              .catch((err: unknown) => {
                if (record.nativeOnly) {
                  warn(
                    `[agy-bridge] native dispatch failed; reply withheld until owned process termination (session=${record.sessionId})`,
                  );
                  return;
                }
                // CR-8：执行路径 reject 不得成未处理拒绝——回错误 result 帧（agy 工具调用
                // 不挂到管道关闭）+ 观测 warn。
                const detail = err instanceof Error ? err.message : String(err);
                warn(
                  `[agy-bridge] 工具调用执行路径异常（session=${record.sessionId}, tool=${f.toolId}）：${detail}`,
                );
                // Keep the MCP waiter blocked until the owned CLI has terminated.
                // An error reply or early pipe close can start another remote request.
                send({ op: 'result', id, ok: false, error: detail });
              })
              .finally(() => {
                record.inFlightCalls -= 1;
                // CR-09-25-…-1：归零清时戳（下一段在途重新起表，硬顶不跨段累积）。
                if (record.inFlightCalls <= 0) record.inFlightSinceMs = undefined;
              });
            return;
          }
          // 未知 op：忽略（前瞻容忍——mcpServer 资产与 shell 版本错位不炸会话）。
          warn(`[agy-bridge] 未知管道 op 忽略（op=${(frame as { op: string }).op}）`);
        }
      });
      socket.on('error', () => {
        /* 断连由 mcpServer EOF 自退语义覆盖；此处吞 socket 错误防 uncaught */
      });
      // G5 W2：socket 关闭清写缝——owner 守卫（socket 躯干比对）：被后到连接覆盖的旧
      // socket 迟到 close 只清自己那份，不得清后继写缝（mirror CR-9 callOwner 模式，复审
      // F7）。'error' 后 Node 恒补发 'close'，单挂 close 即覆盖两路径。
      socket.on('close', () => {
        if (pipeOwners.get(record) === socket) {
          pipeOwners.delete(record);
          record.pipeWriter = undefined;
        }
      });
    });
    server.on('error', (err) => {
      warn(`[agy-bridge] 管道 server 错误（session=${record.sessionId}）：${err.message}`);
    });
    server.listen(record.pipeName, () => {
      if (process.platform === 'linux') {
        secureLinuxUdsSocketFile(record.pipeName);
      } else if (process.platform !== 'win32' && record.pipeName.endsWith('.sock')) {
        try {
          chmodSync(record.pipeName, 0o600);
        } catch {
          /* best-effort */
        }
      }
    });
    return server;
  };

  const closeRecord = (record: BridgeSessionRecord): void => {
    const revokeReason = new Error('agy bridge session revoked');
    // CR-1（09-21 三层 CR）：reason 须 AbortError 形——isAbortLikeError 只认
    // name === 'AbortError'，裸 Error 会被下游当普通失败误分类。
    revokeReason.name = 'AbortError';
    record.abortController.abort(revokeReason);
    // G5 W2：下行写缝同步清除（不待 socket close 事件——revoke 后零推送面）。
    record.pipeWriter = undefined;
    pipeOwners.get(record)?.destroy();
    pipeOwners.delete(record);
    if (record.pipeName) {
      nativeLaunchPipes.delete(record.pipeName);
    }
    if (record.pipeServer) {
      const server = record.pipeServer;
      afterRestrictedAgyPipeClose(record.pipeName, () => {
        try {
          server.close();
          (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        } catch {
          /* best-effort */
        } finally {
          if (process.platform === 'linux') {
            cleanupLinuxUdsSocketFile(record.pipeName);
          } else if (process.platform !== 'win32' && record.pipeName.endsWith('.sock')) {
            try {
              unlinkSync(record.pipeName);
            } catch {
              /* best-effort */
            }
          }
        }
      });
    }
  };

  // ── idle 回收（CR-7：注册表无生命周期即纯慢泄漏——长跑累积无界）──

  const sweepIdleSessions = (): void => {
    const nowMs = now();
    for (const record of [...bySessionId.values()]) {
      // F-501（W1 风险③修 A）：在途调用豁免——ask_author 挂起（等作者提交）与长链工具
      // 同族，帧口径 idle 不适用；释放走 revoke/abort 用户面，不靠 TTL 强杀。
      // CR-09-25-…-1：豁免带 dead-man 硬顶——自首帧在途起超 BRIDGE_SESSION_INFLIGHT_DEAD_MAN_MS
      // 照常回收（计数泄漏形态不得永久免扫；revoke 的 abort 信号贯通会解挂挂起 promise）。
      if (record.inFlightCalls > 0) {
        const inFlightSince = record.inFlightSinceMs ?? nowMs; // 异常态兜底：首次观测即起表
        if (nowMs - inFlightSince <= BRIDGE_SESSION_INFLIGHT_DEAD_MAN_MS) continue;
        warn(
          `[agy-bridge] 桥会话在途调用超过 ${BRIDGE_SESSION_INFLIGHT_DEAD_MAN_MS}ms（dead-man 硬顶，疑似在途计数泄漏），回收（session=${record.sessionId}）`,
        );
        registry.revokeSession(record.sessionId);
        continue;
      }
      if (nowMs - record.lastActivityAt <= idleTtlMs) continue;
      warn(`[agy-bridge] 桥会话空闲超过 ${idleTtlMs}ms，回收（session=${record.sessionId}）`);
      registry.revokeSession(record.sessionId);
    }
  };

  const ensureSweeper = (): void => {
    if (sweeper !== undefined) return;
    const arm = (): void => {
      sweeper = setTimer(() => {
        sweeper = undefined;
        sweepIdleSessions();
        if (bySessionId.size > 0) arm(); // 无会话即停摆——下次 openSession 再武装
      }, sweepIntervalMs);
    };
    arm();
  };

  const registry: AgyBridgeRegistry = {
    openSession(input) {
      const transport = input.transport ?? 'pipe';
      const existing = bySessionId.get(input.sessionId);
      if (
        existing !== undefined &&
        (existing.projectDir !== input.projectDir || (existing.transport ?? 'pipe') !== transport)
      ) {
        // 分支③（CR-6 残余，G5 W2 后唯一 identity 项）：projectDir 或传输类型变更 = 旧会话语义失效
        // ——revoke 重建（关管道 + 吊销 token）。
        warn(
          `[agy-bridge] 桥会话项目目录变更，重建会话（session=${input.sessionId}` +
            `${existing.permissionMode !== input.permissionMode ? `, 权限 ${existing.permissionMode}→${input.permissionMode}` : ''}` +
            `${JSON.stringify(existing.face) !== JSON.stringify(input.face) ? ', 面变更' : ''}）`,
        );
        bySessionId.delete(input.sessionId);
        byToken.delete(existing.token);
        closeRecord(existing);
      } else if (existing !== undefined) {
        // 分支①/②（G5 W2，拍板 4 push 语义）：完全相同输入幂等复用；权限档 ∨ 面变更 =
        // 可变态就地更新，绝不 revoke 重建——权限的 enforcement 在闸层执行时点读
        // record.permissionMode（收紧即时生效，比旧「带病重建周期」更强）；面变更经
        // pipeWriter 推 face_update 帧零重启换面（无 writer = mcpServer 未连/已死 → 跳过
        // 推送，respawn 冷启动面由 prepareHome 写入，闸层 gate 兜底——拍板 2 降级继续）。
        if (existing.abortController.signal.aborted) {
          // CR-1（09-21 三层 CR）：abort 时无在途 turn 则无 revoke 路径——记录残留
          // 毒化控制器（后续本地工具全瞬败）。复用即检测，重建控制器：abort 只为取消
          // 在途执行，不应毒化会话余下生命周期。幂等与状态更新两分支共用（spec
          // vendor-integration abort 生命周期钉死项——复审 F6）。
          existing.abortController = new AbortController();
          warn(`[agy-bridge] 中止后会话复用，重建 abort 控制器（session=${input.sessionId}）`);
        }
        const permChanged = existing.permissionMode !== input.permissionMode;
        const faceChanged = JSON.stringify(existing.face) !== JSON.stringify(input.face);
        if (permChanged || faceChanged) {
          if (permChanged) {
            info(
              `[agy-bridge] 桥会话权限档变更就地生效（session=${input.sessionId}, ${existing.permissionMode} → ${input.permissionMode}）——闸层执行时点即时强制，零重启`,
            );
          }
          existing.permissionMode = input.permissionMode;
          existing.face = input.face;
          existing.faceNames = new Set(input.face.map((t) => t.name));
          if (faceChanged) {
            if (existing.pipeWriter !== undefined) {
              existing.pipeWriter({ op: 'face_update', face: input.face });
              info(
                `[agy-bridge] 桥面变更已推送（session=${input.sessionId}, 工具数=${input.face.length}）——turn 边界零重启换面`,
              );
            } else if (transport === 'pipe') {
              warn(
                `[agy-bridge] 桥面变更推送跳过：无活动写缝（session=${input.sessionId}, 工具数=${input.face.length}）——mcpServer 未连接或已随旧进程退出，模型将持旧面至下次 spawn/换面，闸层兜底`,
              );
            }
          }
        }
        touchActivity(existing);
        return { pipeName: existing.pipeName, token: existing.token };
      }
      // 新建（分支③ revoke 后落此；CR-2：管道名用独立随机 pipeId 派生〔不含 token〕；
      // transport === 'http' 时 pipeName 置空且零命名管道监听）。
      const token = randomUUID();
      const pipeName = transport === 'http' ? '' : bridgePipeName(randomUUID());
      const record: BridgeSessionRecord = {
        transport,
        sessionId: input.sessionId,
        projectDir: input.projectDir,
        permissionMode: input.permissionMode,
        face: input.face,
        faceNames: new Set(input.face.map((t) => t.name)),
        pipeName,
        token,
        abortController: new AbortController(),
        callRecords: [],
        presentResult: { called: false, awaiting: undefined },
        inFlightCalls: 0,
        createdAt: now(),
        lastActivityAt: now(),
      };
      if (transport === 'pipe') {
        record.pipeServer = startPipeServer(record);
        nativeLaunchPipes.set(record.pipeName, { record });
      }
      bySessionId.set(input.sessionId, record);
      byToken.set(token, record);
      ensureSweeper();
      return { pipeName: record.pipeName, token: record.token };
    },
    getSession: (sessionId) => bySessionId.get(sessionId),
    getByToken: (token) => byToken.get(token),
    activeSessions: () => [...bySessionId.values()],
    recordPresentResult(sessionId, awaiting, summary) {
      const record = bySessionId.get(sessionId);
      if (record === undefined) return;
      touchActivity(record);
      record.presentResult = {
        called: true,
        awaiting,
        ...(summary !== undefined ? { summary } : {}),
        at: Date.now(),
      };
    },
    revokeSession(sessionId) {
      const record = bySessionId.get(sessionId);
      if (record === undefined) return false;
      bySessionId.delete(sessionId);
      byToken.delete(record.token);
      closeRecord(record);
      return true;
    },
    disposeAll() {
      sweeper?.clear();
      sweeper = undefined;
      for (const record of [...bySessionId.values()]) {
        bySessionId.delete(record.sessionId);
        byToken.delete(record.token);
        closeRecord(record);
      }
    },
  };
  return registry;
}

// ── 装配（installShellAgyBridgeCore → model-protocols bridgeTurn 内核）──

/**
 * mcpServer.mjs 静态资产路径：bundle 形态 main chunk 在 dist/main → 资产在
 * dist/agy-bridge/（构建期拷贝，mirror lint rulesets 先例）；vitest（源码树）下解析
 * 到错误位置——测试必须显式注入 mcpServerPath。
 */
export function defaultMcpServerAssetPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  if (here.includes(`${path.sep}app.asar${path.sep}`)) {
    const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (!resources) throw new AgyBridgeHomeError('cli-native-mcp-asset-unavailable');
    return path.join(resources, 'agy-bridge', 'mcpServer.mjs');
  }
  return path.resolve(here, '..', 'agy-bridge', 'mcpServer.mjs');
}

export interface ShellAgyBridgeInstallOptions {
  homeRoot?: string;
  authCacheRoot?: string;
  realHome?: string;
  mcpServerPath?: string;
  execPath?: string;
  registry?: AgyBridgeRegistry;
  warn?: (message: string) => void;
}

/** 生产装配点（W4：构造 AgyBridgeCore 注入 bridgeTurn，并返回注册表实例；启动时非致命清扫陈旧 UDS `.sock` 与已退出 ACP 临时隔离目录）。 */
export function installShellAgyBridgeCore(
  opts: ShellAgyBridgeInstallOptions = {},
): AgyBridgeRegistry {
  const homeRoot = opts.homeRoot ?? defaultAgyBridgeHomeRoot();
  const realHome = opts.realHome ?? resolveDefaultAgyRealHome();
  const mcpServerPath = opts.mcpServerPath ?? defaultMcpServerAssetPath();
  const registry = opts.registry ?? createAgyBridgeRegistry({ warn: opts.warn });
  void sweepStaleAcpEphemeralWorkspaces().catch(() => {});
  if (process.platform === 'linux') {
    try {
      sweepStaleLinuxUdsSockets(
        new Set([...nativeLaunchPipes.keys(), ...registry.activeSessions().map((s) => s.pipeName)]),
      );
    } catch {
      /* non-fatal */
    }
  }
  const poolDeps = defaultAgyPoolDeps();
  installBridgeCoreIntoProtocols({
    homeRoot,
    // 09-19 白名单 W2：桥 agent 内容装配（单一来源 = 协议层 renderAgentMarkdown——本层
    // 零内容编写；内核经 prepareHome 载荷透传给 prepareBridgeHome 落盘）。
    bridgeAgentMarkdown: renderAgentMarkdown(CLOSURE_BRIDGE_AGENT),
    poolDeps: {
      ...poolDeps,
      mkdtemp: async (prefix) => claimAgyOwnedWorkingDirectory(await poolDeps.mkdtemp(prefix)),
      spawn: spawnQualifiedAgy,
      removeDir: async (directory) => {
        await poolDeps.removeDir(directory);
        releaseAgyOwnedWorkingDirectory(directory);
      },
    },
    writeHomePayload: (payload) =>
      prepareBridgeHome({
        homeDir: payload.homeDir,
        homeRoot,
        realHome,
        serverName: payload.serverName,
        pipeName: payload.pipeName,
        token: payload.token,
        tools: payload.tools,
        agentMarkdown: payload.agentMarkdown,
        ...(payload.textOnly ? { textOnly: true } : {}),
        ...(payload.nativeControlled ? { nativeControlled: true } : {}),
        ...(payload.inputImageControl ? { inputImageControl: true } : {}),
        ...(payload.nativeControlled && payload.authenticationDirectory
          ? { authenticationDirectory: payload.authenticationDirectory }
          : {}),
        mcpServerPath,
        execPath: opts.execPath ?? realpathSync(process.execPath),
        pid: process.pid,
        sessionId: payload.sessionId,
      }),
    openBridgeSession: (input) => Promise.resolve(registry.openSession(input)),
    warn: opts.warn ?? ((message: string) => logger.warn({ component: 'agy-bridge' }, message)),
    info: (message: string) => logger.info({ component: 'agy-bridge' }, message),
  });
  return registry;
}

// ── 生产运行时单例（main/index.ts whenReady 装配；agyBridgeIpc / agentIpc 注入消费）──
//
// registry 由 installShellAgyBridgeCore 产出的实例**显式登记**（install 本身不写单例——
// 测试直调 install 不污染生产面）；consent store 懒建（缺省真实路径 `~/.orison/agy-bridge/
// consent.json`，测试经 deps 注入显式 store 绕开）。

let productionRegistry: AgyBridgeRegistry | undefined;

registerAgyBridgeConsentStoreFactory(() => createAgyBridgeConsentStore());

/** 生产装配登记（main/index.ts whenReady；测试传 undefined 复位）。 */
export function setProductionAgyBridgeRuntime(
  registry: AgyBridgeRegistry | undefined,
  store?: AgyBridgeConsentStore,
): void {
  productionRegistry = registry;
  if (store !== undefined) setProductionAgyBridgeConsentStore(store);
}

/** 生产注册表（未装配 → undefined——调用方按未配置处理，不 throw）。 */
export function getProductionAgyBridgeRegistry(): AgyBridgeRegistry | undefined {
  return productionRegistry;
}

/** UI 停止钮联动：仅 abort 指定桥会话在途工具执行（会话销毁仍归 turn abort 路径）；无会话返回 false。 */
export function abortBridgeSession(sessionId: string): boolean {
  const record = productionRegistry?.getSession(sessionId);
  if (record === undefined) return false;
  const reason = new Error('agy bridge session aborted by user');
  // CR-1（09-21 三层 CR）：reason 须 AbortError 形——isAbortLikeError 只认
  // name === 'AbortError'，裸 Error 会被下游当普通失败误分类（abort 分类链断裂）。
  reason.name = 'AbortError';
  record.abortController.abort(reason);
  return true;
}

/** 生产同意存储（懒建；路径单源 defaultAgyBridgeConsentFilePath）。 */
export function getProductionAgyBridgeConsentStore(): AgyBridgeConsentStore {
  return getCoreConsentStore() as AgyBridgeConsentStore;
}
