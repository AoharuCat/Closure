import os from 'node:os';
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { app } from 'electron';
import type { ClientIdentitySetting } from '@closure/shared-contracts';

/**
 * D3 客户端标识（parent research/d3-model-gateway-client-identity-2026-10-04.md）：
 * shell 唯一 resolveModel 在这里把 key.clientIdentity 解析成出站 User-Agent 成品串，
 * 挂到 ResolvedModel.clientUserAgent 由协议层注入标识槽。版本不硬编码：
 * - pi-default 与固定 pi-ai `getPiUserAgent()` 同格式（commit
 *   a13d35a742c6ef8462812a28fbe1d8c8b7431c32 packages/ai/src/utils/pi-user-agent.ts）：
 *   `pi (<platform> <release>; <arch>)`，不编造 Pi Coding Agent 版本。
 * - closure 的 appVersion 取实际构建 app.getVersion()，piVersion 读固定依赖
 *   @earendil-works/pi-ai 的 package.json（exports 不暴露 ./package.json，故解析
 *   主入口后向上一级读文件——docParsing.resolveStandardFontDataUrl 同款双兜底）。
 * 标识只占 User-Agent 槽：不写 API Key/账号/路径/秘密，不改协议/认证头，不模拟
 * CLI/OAuth 身份；选择标识不等于服务商套餐准入。非 Electron 上下文（单测）里
 * app.getVersion() 不可用时 appVersion 落 'dev'——该形态无真实出站流量，测试用
 * setClientIdentityVersionsForTest 注入确定值。
 */

let cachedClosureVersions: { appVersion: string; piVersion: string } | null = null;

/** Test seam: deterministic versions for unit/wire fixtures (no Electron app object). */
export function setClientIdentityVersionsForTest(v: {
  appVersion: string;
  piVersion: string;
}): void {
  cachedClosureVersions = v;
}

export function resetClientIdentityVersionsForTest(): void {
  cachedClosureVersions = null;
}

function resolveAppVersion(): string {
  try {
    const version = app?.getVersion();
    if (typeof version === 'string' && version.length > 0) return version;
  } catch {
    /* 非 Electron 上下文——落 dev 标记（见模块注释） */
  }
  return 'dev';
}

function resolvePiAiVersion(): string {
  try {
    // exports 不含 './package.json'：解析 '.' 主入口（dist/index.js），包根在上一级。
    let entry: string | undefined;
    try {
      entry = createRequire(import.meta.url).resolve('@earendil-works/pi-ai');
    } catch {
      // electron-vite CJS bundle：__dirname 指 dist/main（dev 为源码目录）——pi-ai
      // externalized，从该处可解析（docParsing 双兜底同款）。
      if (typeof __dirname === 'string') {
        entry = createRequire(path.join(__dirname, 'index.cjs')).resolve('@earendil-works/pi-ai');
      }
    }
    if (!entry) return 'unknown';
    const pkgPath = path.join(path.dirname(entry), '..', 'package.json');
    if (!existsSync(pkgPath)) return 'unknown';
    const version = (JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: unknown }).version;
    return typeof version === 'string' && version.length > 0 ? version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function closureVersions(): { appVersion: string; piVersion: string } {
  if (!cachedClosureVersions) {
    cachedClosureVersions = { appVersion: resolveAppVersion(), piVersion: resolvePiAiVersion() };
  }
  return cachedClosureVersions;
}

/** 与固定 pi-ai getPiUserAgent() 逐字同格式（见模块注释的来源锚点）。 */
export function piDefaultUserAgent(): string {
  return `pi (${os.platform()} ${os.release()}; ${os.arch()})`;
}

export function closureUserAgent(): string {
  const { appVersion, piVersion } = closureVersions();
  return `Closure/${appVersion} (Pi AI/${piVersion}; ${os.platform()} ${os.release()}; ${os.arch()})`;
}

/**
 * resolveModel 单点消费：identity → User-Agent 成品串。调用方（modelGatewayIpc
 * resolveModel）只对 HTTP 形态键调用；CLI 形态键（antigravity-cli）不进此函数
 * （schema refine 已拒 clientIdentity，CLI 沿其实际客户端合同）。
 */
export function computeClientUserAgent(identity: ClientIdentitySetting): string {
  return identity === 'closure' ? closureUserAgent() : piDefaultUserAgent();
}
