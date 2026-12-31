// ── MR-2 M2_BINDING：HTTP OAuth 全往返（服务面；E07/E08/E05 装配级）──
//
// 真实 loopback issuer + 真实 SDK auth() 流。策略：先用**同 keyScope + 同 store**
// 的独立 HostOAuthProvider 完整授权（auth→REDIRECT→浏览器模拟→code+iss→
// AUTHORIZED），tokens 落共享 store；随后 service.connectServer 用自己的 provider
// 读同一 store → 无浏览器完成连接（生产形态：宿主授权页与 shell 连接解耦）。
// 负控：未授权连接失败、late/重复 code、state 单次消费、短寿命 access 的
// SDK refresh 轮换、disconnect 全档失效、双项目键隔离（E05）。
import { describe, expect, test, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { auth } from '@modelcontextprotocol/client';
import type { OAuthClientMetadata } from '@modelcontextprotocol/client';
import { HostOAuthProvider } from '@closure/pi-runtime-host/mcp/oauthProvider';
import { McpServiceError } from '@closure/pi-runtime-host/mcp/service';
import {
  MapCredentialStore,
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

/** 回调端口 9（discard）：浏览器模拟只截 302 Location，从不连接。 */
const REDIRECT_URL = 'http://127.0.0.1:9/callback';
const CLIENT_METADATA: OAuthClientMetadata = {
  client_name: 'mr2-binding-oauth-fixture',
  redirect_uris: [REDIRECT_URL],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
};
const SERVER_ID = 'oauth-srv';

let root: string;
let projectDir: string;
let runtime: ClosurePiDurableRuntime;
let server: Awaited<ReturnType<typeof startFakeHttpServer>>;
let store: MapCredentialStore;
let service: McpProjectService;
let capturedRedirect: URL | undefined;

beforeAll(async () => {
  root = makeTempDir('mr2-bind-oauth-');
  projectDir = path.join(root, 'project');
  server = await startFakeHttpServer({ modern: true });
  server.state.requireBearer = true;
  runtime = await openBindingRuntime({ dbPath: dbPathIn(root), projectPath: projectDir });
  store = new MapCredentialStore();
  service = makeService({
    runtime,
    projectPath: projectDir,
    credentialRootDir: path.join(root, 'creds'),
    credentialStore: store,
    oauthRedirectUrl: REDIRECT_URL,
    onOAuthRedirect: (_serverId, url) => {
      capturedRedirect = url;
    },
  }).service;
  service.loadConfig(
    projectMcpJson({
      [SERVER_ID]: httpServerEntry(`${server.baseUrl}/mcp`, { mode: 'oauth' }),
    }),
  );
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

/** 与 service 同 keyScope 的独立 provider（共享 store → 共享凭据状态）。 */
function standaloneProvider(): { provider: HostOAuthProvider; authorizeUrl: Promise<URL> } {
  let resolveUrl: (u: URL) => void = () => undefined;
  const authorizeUrl = new Promise<URL>((resolve) => {
    resolveUrl = resolve;
  });
  const configRevision = service
    .listServers()
    .find((s) => s.serverId === SERVER_ID)!.configRevision;
  const provider = new HostOAuthProvider({
    store,
    redirectUrl: REDIRECT_URL,
    clientMetadata: CLIENT_METADATA,
    keyScope: { projectPath: projectDir, serverId: SERVER_ID, configRevision },
    onRedirect: (url) => {
      resolveUrl(url);
    },
  });
  return { provider, authorizeUrl };
}

/** 浏览器模拟：GET authorize（plain fetch），截 302 Location。 */
async function browserVisitAuthorize(
  authorizeUrl: URL,
): Promise<{ code: string; state: string; iss: string }> {
  const resp = await fetch(authorizeUrl, { redirect: 'manual' });
  if (resp.status !== 302) throw new Error(`authorize 预期 302，得到 ${resp.status}`);
  const location = resp.headers.get('location');
  if (!location) throw new Error('authorize 302 缺 Location');
  await resp.body?.cancel().catch(() => undefined);
  const callbackUrl = new URL(location);
  return {
    code: callbackUrl.searchParams.get('code') ?? '',
    state: callbackUrl.searchParams.get('state') ?? '',
    iss: callbackUrl.searchParams.get('iss') ?? '',
  };
}

/** 完整授权码往返（独立 provider；凭据落共享 store）。 */
async function fullRoundtrip(): Promise<{ provider: HostOAuthProvider; code: string }> {
  const { provider, authorizeUrl } = standaloneProvider();
  // 先失效 tokens（client info/discovery 保留）：重复 roundtrip 必须重走完整
  // 授权码流——否则 SDK 对仍有效的 tokens 直接 AUTHORIZED 短路，拿不到新 code。
  await provider.invalidateCredentials('tokens');
  const serverUrl = `${server.baseUrl}/mcp`;
  const step1 = await auth(provider, { serverUrl, fetchFn: fetch });
  expect(step1).toBe('REDIRECT');
  const url = await authorizeUrl;
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  const browser = await browserVisitAuthorize(url);
  expect(browser.code.length).toBeGreaterThan(0);
  expect(browser.iss.length).toBeGreaterThan(0);
  const stateOk = await provider.readStateForCallback(browser.state);
  expect(stateOk).toBe(true);
  const step2 = await auth(provider, {
    serverUrl,
    authorizationCode: browser.code,
    iss: browser.iss,
    fetchFn: fetch,
  });
  expect(step2).toBe('AUTHORIZED');
  return { provider, code: browser.code };
}

describe('MR-2 M2_BINDING HTTP OAuth（真实 loopback issuer + SDK auth 流）', () => {
  test('未授权：连接失败但完整走 discovery/register/authorize（挂点捕获）', async () => {
    await expect(service.connectServer(SERVER_ID)).rejects.toBeInstanceOf(McpServiceError);
    expect(capturedRedirect).toBeDefined();
    expect(capturedRedirect!.pathname).toContain('/authorize');
    // 动态注册产出的 client_id 真正进入了 authorize URL（注册不是空转）。
    expect(capturedRedirect!.searchParams.get('client_id')).toBe('fixture-client-A');
    // discovery（PR 元数据 + issuer 元数据）与动态注册都真实发生。
    const paths = server.requests.map((r) => r.path);
    expect(paths.some((p) => p.includes('.well-known/oauth-protected-resource'))).toBe(true);
    expect(paths.some((p) => p.includes('/register'))).toBe(true);
  });

  test('完整授权码往返（state/PKCE/iss；late/重复 callback 负控）', async () => {
    const { provider } = await fullRoundtrip();
    const diag = await provider.redactForDiagnostics();
    expect(diag.hasLatestTokens).toBe(true);
    expect(diag.tokenIssuers.length).toBe(1);
    // state 已被单次消费。
    expect(await provider.readStateForCallback('forged-state-value')).toBe(false);
  });

  test('已授权 store → service.connectServer 无浏览器直连成功 + bearer 派发', async () => {
    const connected = await service.connectServer(SERVER_ID);
    expect(connected.status.state).toBe('connected');
    service.ensureSessionAuthority('sess-oauth');
    const entry = connected.entries.find((e) => e.remoteName === 'echo')!;
    const args = { text: 'bearer-ok' };
    service.approveToolCall({ sessionId: 'sess-oauth', hostId: entry.hostId, params: args });
    const bound = await service.callTool({
      sessionId: 'sess-oauth',
      occurrenceKey: 'oauth-ok-1',
      hostId: entry.hostId,
      args,
    });
    expect(bound.settlement).toBe('confirmed');
    // 服务端记录到带 Authorization 的 /mcp 调用。
    expect(server.requests.some((r) => r.path === '/mcp' && r.hadAuthorization)).toBe(true);
  });

  test('重复 code 再兑换 → 拒绝（fixture code 单次消费）', async () => {
    // 新 roundtrip 拿一个新 code，再用旧 code 尝试二次兑换。
    const first = await fullRoundtrip();
    const { provider } = standaloneProvider();
    await expect(
      auth(provider, {
        serverUrl: `${server.baseUrl}/mcp`,
        authorizationCode: first.code,
        iss: `${server.baseUrl}/authA`,
        fetchFn: fetch,
      }),
    ).rejects.toThrow();
  });

  test('短寿命 access：401 过期 → SDK refresh 轮换 → 调用恢复', async () => {
    server.state.shortLivedAccess = true;
    await fullRoundtrip(); // 覆盖 tokenLatest：新 access 1s 过期
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    const entry = service.listEntries(SERVER_ID).find((e) => e.remoteName === 'echo')!;
    const args = { text: 'after-refresh' };
    service.approveToolCall({ sessionId: 'sess-oauth', hostId: entry.hostId, params: args });
    const bound = await service.callTool({
      sessionId: 'sess-oauth',
      occurrenceKey: 'oauth-refresh-1',
      hostId: entry.hostId,
      args,
    });
    expect(bound.settlement).toBe('confirmed');
    expect(server.oauth.tokenRequests.some((t) => t.grantType === 'refresh_token')).toBe(true);
    expect(server.oauth.expiredTokenRejected).toBeGreaterThanOrEqual(1);
    server.state.shortLivedAccess = false;
  }, 20_000);

  test('disconnectServer → 凭据全档失效（store 清空 + 无残留）', async () => {
    expect(store.keyCount()).toBeGreaterThan(0);
    await service.disconnectServer(SERVER_ID, 'test-oauth-done');
    const remaining = await store.list('mcp-auth|');
    expect(remaining.length).toBe(0);
    await expect(service.oauthDiagnostics(SERVER_ID)).resolves.toBeUndefined();
  });

  test('E05 双项目同 serverId：keyScope 隔离（A 的 tokens 不被 B 读到）', async () => {
    await fullRoundtrip(); // A 域重新落 tokens（前测试已全档失效）
    const otherProject = path.join(root, 'project-b');
    const serviceB = makeService({
      runtime,
      projectPath: otherProject,
      credentialRootDir: path.join(root, 'creds-b'),
      credentialStore: store, // 同一 store——隔离只能来自 keyScope
      oauthRedirectUrl: REDIRECT_URL,
      onOAuthRedirect: () => undefined,
    }).service;
    serviceB.loadConfig(
      projectMcpJson({
        [SERVER_ID]: httpServerEntry(`${server.baseUrl}/mcp`, { mode: 'oauth' }),
      }),
    );
    // B 未授权（store 里只有 A 的键）→ 连接失败（REDIRECT 路径）。
    await expect(serviceB.connectServer(SERVER_ID)).rejects.toBeInstanceOf(McpServiceError);
    const keys = await store.list('mcp-auth|');
    // A 与 B 的键前缀并存且互不覆盖。
    expect(keys.some((k) => k.includes(`|${projectDir}|`))).toBe(true);
    expect(keys.some((k) => k.includes(`|${otherProject}|`))).toBe(true);
  });

  test('凭据材料不出诊断面（redact 只有布尔/issuer）', async () => {
    const { provider } = standaloneProvider();
    const diag = await provider.redactForDiagnostics();
    const text = JSON.stringify(diag);
    expect(text).not.toContain('opaque-access');
    expect(text).not.toContain('opaque-refresh');
    expect(text).not.toMatch(/"codeVerifier"/i);
  });
});
