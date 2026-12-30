import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinoLogSanitizer } from '@closure/shared-contracts/logging/sanitize';
import { LOCAL_LOG_EVENT_NAMES } from '@closure/shared-contracts/logging/eventNames';
import {
  AgyBridgeHomeError,
  installShellAgyBridgeCore,
  prepareBridgeHome,
} from '../main/ipc/agyBridge';
import {
  extractSafeCliErrorInfo,
  readSanitizedAcpLogTail,
  sanitizeAcpLogLine,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpDiagnostics';
import { methods } from '@agentclientprotocol/sdk';
import {
  AntigravityAcpExecutorError,
  AntigravityAcpSilentError,
  createAntigravityAcpTurn,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import { acpAgent, acpInput, acpMemoryWire } from './antigravityAcpFixture';
import { priceBillableGroup } from '../main/ipc/usageIpc';
import { projectToolSpecForNative, registerBuiltinTools, registry } from '@closure/desktop-agent';

describe('Safe stream/ACP diagnostics, log sanitization, and compact bridge tool manifests', () => {
  let root: string;
  let homeRoot: string;
  let realHome: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'closure-u1-p0-')));
    realHome = path.join(root, 'fake-real-home');
    homeRoot = path.join(root, 'profiles');
    await fs.mkdir(realHome, { recursive: true });
    installShellAgyBridgeCore({ homeRoot, realHome });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  it('preserves structured safe error codes through Pino log sanitizer and captures last 20 sanitized acp.log lines without leaking secrets', async () => {
    const sanitizer = createPinoLogSanitizer({
      eventNames: LOCAL_LOG_EVENT_NAMES,
      knownSecrets: ['super-secret-oauth-token-12345'],
    });

    const authErr = new AgyBridgeHomeError('cli-native-auth-owned-changed');
    const authFields = extractSafeCliErrorInfo(authErr);
    expect(authFields).toEqual({
      errorCode: 'cli-native-auth-owned-changed',
      failureKind: 'auth-or-isolation',
      providerKind: 'antigravity-cli',
      stage: 'auth-owned',
    });

    const execErr = new AntigravityAcpExecutorError('building-toolbox');
    expect(extractSafeCliErrorInfo(execErr)).toEqual({
      errorCode: 'cli-acp-agent-executor-error',
      failureKind: 'acp-executor',
      providerKind: 'antigravity-cli',
      stage: 'building-toolbox',
    });

    // Ensure raw secrets / prompts inside an Error message NEVER leak through extractSafeCliErrorInfo or Pino sanitizer.
    const leakyErr = new Error(
      'cli-native-auth-owned-changed Bearer ya29.SECRET_ACCESS_TOKEN C:\\Users\\alice\\novel.md super-secret-oauth-token-12345',
    );
    const leakySafe = extractSafeCliErrorInfo(leakyErr);
    expect(leakySafe.errorCode).toBe('cli-native-auth-owned-changed');
    const streamRecord = JSON.parse(
      sanitizer.hooks.streamWrite(
        JSON.stringify({
          level: 50,
          err: { type: leakyErr.name, message: leakyErr.message },
          sessionId: 'sess-u1-1',
          errorCode: leakySafe.errorCode,
          failureKind: leakySafe.failureKind,
          providerKind: leakySafe.providerKind,
          stage: leakySafe.stage,
          msg: 'agent stream error',
        }),
      ),
    ) as Record<string, unknown>;
    expect(streamRecord.msg).toBe('agent stream error');
    expect(streamRecord.errorCode).toBe('cli-native-auth-owned-changed');
    expect(streamRecord.failureKind).toBe('auth-or-isolation');
    expect(streamRecord.providerKind).toBe('antigravity-cli');
    expect(streamRecord.stage).toBe('auth-owned');
    expect(JSON.stringify(streamRecord)).not.toContain('SECRET_ACCESS_TOKEN');
    expect(JSON.stringify(streamRecord)).not.toContain('super-secret-oauth-token-12345');
    expect(JSON.stringify(streamRecord)).not.toContain('novel.md');

    // Verify 35-line acp.log tail extraction keeps only last 20 lines and scrubs secrets/paths/emails/prompts.
    const logHome = path.join(root, 'acp-log-home');
    await fs.mkdir(logHome, { recursive: true });
    const acpLines: string[] = [];
    for (let i = 1; i <= 30; i++) {
      acpLines.push(`2026/11/23 01:26:${String(i).padStart(2, '0')} INFO step-${i} ready`);
    }
    acpLines.push('2026/11/23 01:26:31 OAuth: authenticated successfully for user@example.com');
    acpLines.push(
      '2026/11/23 01:26:32 Authorization: Bearer ya29.SECRET_TOKEN_XYZ refresh_token=1//REFRESH_SECRET',
    );
    acpLines.push(
      '2026/11/23 01:26:33 Connecting to http://127.0.0.1:9692/mcp for C:\\Users\\alice\\Documents\\secret.txt',
    );
    acpLines.push(
      '2026/11/23 01:26:34 {"prompt":"TOP SECRET NOVEL CHAPTER","method":"session/prompt"}',
    );
    acpLines.push('2026/11/23 01:26:35 ERROR building toolbox failed');
    await fs.writeFile(path.join(logHome, 'acp.log'), `${acpLines.join('\n')}\n`, 'utf8');

    const tail = await readSanitizedAcpLogTail(logHome, 20);
    expect(tail.present).toBe(true);
    expect(tail.lines).toHaveLength(20);
    expect(tail.lines[0]).toContain('step-16');
    expect(tail.lines.at(-1)).toContain('ERROR building toolbox failed');
    const joinedTail = tail.lines.join('\n');
    expect(joinedTail).not.toContain('user@example.com');
    expect(joinedTail).not.toContain('SECRET_TOKEN_XYZ');
    expect(joinedTail).not.toContain('REFRESH_SECRET');
    expect(joinedTail).not.toContain('secret.txt');
    expect(joinedTail).not.toContain('TOP SECRET NOVEL CHAPTER');
    expect(joinedTail).toContain('[email]');
    expect(joinedTail).toContain('[redacted]');
    expect(joinedTail).toContain('[path]');
    expect(joinedTail).toContain('[url]');

    // Confirm Pino sanitizer preserves acpLogTail under 'Antigravity native transport'.
    const acpDiagRecord = JSON.parse(
      sanitizer.hooks.streamWrite(
        JSON.stringify({
          level: 50,
          component: 'agy-acp',
          phase: 'acp-failure-diagnostic',
          mode: 'single-session',
          errorCode: 'cli-native-auth-owned-changed',
          failureKind: 'auth-or-isolation',
          providerKind: 'antigravity-cli',
          stage: 'auth-owned',
          acpLogPresent: true,
          acpLogTail: [...tail.lines],
          msg: 'Antigravity native transport',
        }),
      ),
    ) as Record<string, unknown>;
    expect(acpDiagRecord.msg).toBe('Antigravity native transport');
    expect(acpDiagRecord.errorCode).toBe('cli-native-auth-owned-changed');
    expect(Array.isArray(acpDiagRecord.acpLogTail)).toBe(true);
    expect((acpDiagRecord.acpLogTail as string[]).length).toBe(20);

    // Direct unit assertion on sanitizeAcpLogLine with JWT + API key
    const scrubbed = sanitizeAcpLogLine(
      'token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig sk-1234567890abcdef',
    );
    expect(scrubbed).not.toContain('eyJhbGci');
    expect(scrubbed).not.toContain('sk-1234567890abcdef');
  });

  it('closes all P1 diagnostic leak vectors end-to-end through Pino sanitizer (spaced paths, quoted/compound secrets, slog/truncated payloads, >32KiB single-line tail, strict errorCode allowlist)', async () => {
    const sanitizer = createPinoLogSanitizer({
      eventNames: LOCAL_LOG_EVENT_NAMES,
    });

    const winSpaced = sanitizeAcpLogLine(
      '2026/11/23 01:26:33 Loading C:\\Users\\Zhang Wei\\Documents\\Secret Novel\\ch1.md',
    );
    const uncSpaced = sanitizeAcpLogLine(
      '2026/11/23 01:26:33 Reading \\\\fileserver\\Zhang Wei\\Secret Novel\\ch2.md',
    );
    const posixSpaced = sanitizeAcpLogLine(
      '2026/11/23 01:26:33 Reading /Users/Zhang Wei/Secret Novel/ch3.md',
    );
    for (const line of [winSpaced, uncSpaced, posixSpaced]) {
      expect(line).toContain('[path]');
      expect(line).not.toContain('Zhang');
      expect(line).not.toContain('Wei');
      expect(line).not.toContain('Secret Novel');
      expect(line).not.toContain('ch1.md');
      expect(line).not.toContain('ch2.md');
      expect(line).not.toContain('ch3.md');
    }

    const jsonSecrets = sanitizeAcpLogLine(
      '{"refresh_token":"opaque-secret-999","client_secret":"topsecret-42","mcp_token":"bridge-777","access_key":"ak-888"}',
    );
    expect(jsonSecrets).not.toContain('opaque-secret-999');
    expect(jsonSecrets).not.toContain('topsecret-42');
    expect(jsonSecrets).not.toContain('bridge-777');
    expect(jsonSecrets).not.toContain('ak-888');

    const hyphenToken = sanitizeAcpLogLine(
      'auth failed ya29.SECRET_OAUTH_TAIL- sk-1234567890abcdef-',
    );
    expect(hyphenToken).not.toContain('SECRET_OAUTH_TAIL');
    expect(hyphenToken).not.toContain('1234567890abcdef');
    expect(hyphenToken).not.toContain('[redacted]-');

    const slogLine = sanitizeAcpLogLine(
      'time=2026-11-23 level=DEBUG prompt="用户绝密小说正文段落" method=prompt',
    );
    expect(slogLine).not.toContain('用户绝密小说正文段落');
    expect(slogLine).toContain('"[field]":"[omitted]"');

    const truncatedJson = sanitizeAcpLogLine('{"text":"截断未闭合的用户正文内容 SECRET_NOVEL_LINE');
    expect(truncatedJson).not.toContain('截断未闭合的用户正文内容');
    expect(truncatedJson).not.toContain('SECRET_NOVEL_LINE');
    expect(truncatedJson).toContain('"[field]":"[omitted]"');

    const pinoOut = sanitizer.hooks.streamWrite(
      JSON.stringify({
        level: 50,
        component: 'agy-acp',
        phase: 'acp-failure-diagnostic',
        mode: 'single-session',
        errorCode: 'cli-native-auth-owned-changed',
        acpLogPresent: true,
        acpLogTail: [
          winSpaced,
          uncSpaced,
          posixSpaced,
          jsonSecrets,
          hyphenToken,
          slogLine,
          truncatedJson,
        ],
        msg: 'Antigravity native transport',
      }),
    );
    for (const forbidden of [
      'Zhang',
      'Wei',
      'Secret Novel',
      'opaque-secret-999',
      'topsecret-42',
      'bridge-777',
      'ak-888',
      'SECRET_OAUTH_TAIL',
      '用户绝密小说正文段落',
      'SECRET_NOVEL_LINE',
    ]) {
      expect(pinoOut).not.toContain(forbidden);
    }

    const hugeHome = path.join(root, 'acp-huge-single-line');
    await fs.mkdir(hugeHome, { recursive: true });
    const hugeSingleLine = `{"prompt":"${'SECRET_NOVEL_BODY_'.repeat(3000)}TAIL_SECRET_MARKER_999"}`;
    expect(Buffer.byteLength(hugeSingleLine, 'utf8')).toBeGreaterThan(32 * 1024);
    await fs.writeFile(path.join(hugeHome, 'acp.log'), hugeSingleLine, 'utf8');
    const hugeTail = await readSanitizedAcpLogTail(hugeHome, 20);
    expect(hugeTail).toEqual({ present: true, lines: [] });

    const tokenInCodeErr = Object.assign(new Error('request failed'), {
      code: 'ya29.SECRET_OAUTH_TOKEN_XYZ',
    });
    const tokenInCodeSafe = extractSafeCliErrorInfo(tokenInCodeErr);
    expect(tokenInCodeSafe.errorCode).toBe('unclassified');
    expect(JSON.stringify(tokenInCodeSafe)).not.toContain('ya29');
    expect(JSON.stringify(tokenInCodeSafe)).not.toContain('SECRET_OAUTH_TOKEN_XYZ');

    const secretSuffixMsgErr = new Error('cli-auth-failed:alice_secret_passphrase');
    const secretSuffixMsgSafe = extractSafeCliErrorInfo(secretSuffixMsgErr);
    expect(secretSuffixMsgSafe.errorCode).toBe('cli-auth-failed');
    expect(JSON.stringify(secretSuffixMsgSafe)).not.toContain('alice_secret_passphrase');

    const secretSuffixCodeErr = Object.assign(new Error('auth error'), {
      code: 'cli-auth-failed:alice_secret_passphrase',
    });
    const secretSuffixCodeSafe = extractSafeCliErrorInfo(secretSuffixCodeErr);
    expect(secretSuffixCodeSafe.errorCode).toBe('cli-auth-failed');
    expect(JSON.stringify(secretSuffixCodeSafe)).not.toContain('alice_secret_passphrase');

    const trailingColonErr = new Error('cli-native-auth-owned-changed: internal detail');
    const trailingColonSafe = extractSafeCliErrorInfo(trailingColonErr);
    expect(trailingColonSafe.errorCode).toBe('cli-native-auth-owned-changed');
    expect(trailingColonSafe.stage).toBe('auth-owned');

    expect(
      extractSafeCliErrorInfo(new Error('cli-acp-agent-executor-error:building-toolbox')),
    ).toMatchObject({
      errorCode: 'cli-acp-agent-executor-error:building-toolbox',
      failureKind: 'acp-executor',
      stage: 'building-toolbox',
    });
    expect(extractSafeCliErrorInfo(new Error('acp-spike-stopped:max_tokens'))).toMatchObject({
      errorCode: 'acp-spike-stopped:max_tokens',
      failureKind: 'acp-transport',
    });
    expect(
      extractSafeCliErrorInfo(new Error('cli-native-auth-cleanup-failed:snapshot-remove')),
    ).toMatchObject({
      errorCode: 'cli-native-auth-cleanup-failed:snapshot-remove',
      failureKind: 'auth-or-isolation',
      stage: 'snapshot-remove',
    });
    expect(extractSafeCliErrorInfo(new Error('claude-cli:discovery-failed'))).toMatchObject({
      errorCode: 'claude-cli:discovery-failed',
      providerKind: 'claude-code-cli',
    });
    expect(
      extractSafeCliErrorInfo(Object.assign(new Error('busy'), { code: 'EBUSY' })).errorCode,
    ).toBe('EBUSY');
    expect(
      extractSafeCliErrorInfo(Object.assign(new Error('rate limited'), { code: 'http_429' })),
    ).toMatchObject({
      errorCode: 'http_429',
      failureKind: 'rate-limit',
    });

    const silentCases = [
      {
        code: 'cli-acp-agent-execution-terminated' as const,
        failureKind: 'acp-executor' as const,
        stage: 'executor',
        retryable: false,
      },
      {
        code: 'cli-acp-empty-degenerated-turn' as const,
        failureKind: 'acp-executor' as const,
        stage: 'empty-degenerated-turn',
        retryable: true,
      },
      {
        code: 'cli-acp-network-issue' as const,
        failureKind: 'acp-transport' as const,
        stage: 'network',
        retryable: true,
      },
      {
        code: 'cli-acp-server-overloaded' as const,
        failureKind: 'acp-transport' as const,
        stage: 'overloaded',
        retryable: true,
      },
      {
        code: 'cli-acp-credits-exhausted' as const,
        failureKind: 'rate-limit' as const,
        stage: 'credits',
        retryable: false,
      },
      {
        code: 'cli-acp-resource-exhausted' as const,
        failureKind: 'rate-limit' as const,
        stage: 'rate-limit',
        retryable: true,
      },
      {
        code: 'cli-acp-quota-reached' as const,
        failureKind: 'rate-limit' as const,
        stage: 'quota',
        retryable: false,
        resetAfter: '1h18m40s',
      },
      {
        code: 'cli-acp-verification-required' as const,
        failureKind: 'auth-or-isolation' as const,
        stage: 'verification',
        retryable: false,
      },
      {
        code: 'cli-acp-account-disabled' as const,
        failureKind: 'auth-or-isolation' as const,
        stage: 'account-disabled',
        retryable: false,
      },
    ];
    for (const c of silentCases) {
      const err = new AntigravityAcpSilentError(c);
      expect(extractSafeCliErrorInfo(err)).toEqual({
        errorCode: c.code,
        failureKind: c.failureKind,
        providerKind: 'antigravity-cli',
        stage: c.stage,
      });
    }

    for (const protocol of ['antigravity-cli', 'codex-cli', 'claude-code-cli'] as const) {
      expect(
        priceBillableGroup(
          {
            keyId: 'k-cli',
            modelId: 'gemini-4-argon-high',
            protocol,
            calls: 3,
            measurement: 'actual',
            counts: { inputTokens: 10_000, outputTokens: 2_000 },
            missingUnits: [],
          },
          {
            currency: 'USD',
            components: [
              { unit: 'input-tokens', per: 1_000_000, amount: 3 },
              { unit: 'output-tokens', per: 1_000_000, amount: 15 },
            ],
          },
        ),
      ).toBeUndefined();
    }
  });

  it('writes compact bridge/tools.json under 1 MiB for the full execution-mode builtin toolbox without copying private tokens', async () => {
    registerBuiltinTools();
    const executionFace = registry.all().map((spec) => {
      const projected = projectToolSpecForNative(spec);
      return {
        name: projected.id,
        description: projected.description,
        inputSchema: projected.parametersJson,
      };
    });
    expect(executionFace.length).toBeGreaterThanOrEqual(100);
    const legacyPrettyBytes = Buffer.byteLength(JSON.stringify(executionFace, null, 2), 'utf8');
    expect(legacyPrettyBytes).toBeGreaterThan(1024 * 1024);

    const profileDir = path.join(homeRoot, 'closure-acp-full-exec-toolbox');
    await prepareBridgeHome({
      acp: true,
      nativeControlled: true,
      homeDir: profileDir,
      homeRoot,
      realHome,
      serverName: 'novel-writing',
      pipeName: '',
      token: 'tok-full-exec-1',
      tools: executionFace,
      pid: process.pid,
      sessionId: 'full-exec-session',
    });

    const toolsJsonPath = path.join(profileDir, 'bridge', 'tools.json');
    const toolsStat = await fs.lstat(toolsJsonPath);
    expect(toolsStat.isFile()).toBe(true);
    expect(toolsStat.size).toBeLessThan(1024 * 1024);
    expect(toolsStat.size).toBeLessThan(legacyPrettyBytes);
    expect(JSON.parse(await fs.readFile(toolsJsonPath, 'utf8'))).toEqual(executionFace);
    // Standard ACP decoupling: no private OAuth token file is ever copied into bridge homes.
    await expect(
      fs.stat(path.join(profileDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')),
    ).rejects.toThrow();
  });

  it('BUG-P1-38A: caps bounded maxRounds=2 ACP epoch tool calls with clean wrap-up guidance while leaving unbounded turns intact', async () => {
    const readTool = {
      id: 'read_chapters',
      description: 'Read chapter',
      parametersJson: { type: 'object', properties: { chapterId: { type: 'string' } } },
    };
    const hostCalls: string[] = [];
    const dispatchResults: unknown[] = [];
    const turnRefBox: { current?: ReturnType<typeof createAntigravityAcpTurn> } = {};

    const boundedWire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        dispatchResults.push(
          await turnRefBox.current!.nativeDispatch('c1', readTool.id, { chapterId: 'ch1' }),
          await turnRefBox.current!.nativeDispatch('c2', readTool.id, { chapterId: 'ch2' }),
          await turnRefBox.current!.nativeDispatch('c3', readTool.id, { chapterId: 'ch3' }),
          await turnRefBox.current!.nativeDispatch('c4', readTool.id, { chapterId: 'ch4' }),
        );
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Council verdict based on ch1+ch2.' },
          },
        });
        return { stopReason: 'end_turn' };
      }),
    );

    turnRefBox.current = createAntigravityAcpTurn({
      streams: boundedWire.streams,
      profileMcp: true,
      epoch: 0,
      input: acpInput({ mode: 'closure-tools', tools: [readTool], maxRounds: 2 }),
      callbacks: {
        onDelta: () => {},
        onUsage: () => {},
        onVisibleRound: () => {},
        onAssistant: async (batch) => {
          hostCalls.push(batch.toolCalls[0]!.id);
          return [{ id: batch.toolCalls[0]!.id, output: `DATA:${batch.id}`, isError: false }];
        },
      },
      assertCurrent: async () => {},
    });

    try {
      const result = await turnRefBox.current.run();
      expect(result.text).toBe('Council verdict based on ch1+ch2.');
      expect(hostCalls).toHaveLength(2);
      expect(dispatchResults[0]).toMatchObject({ ok: true });
      expect(dispatchResults[1]).toMatchObject({ ok: true });
      for (const capped of dispatchResults.slice(2) as Array<{ ok: boolean; output: string }>) {
        expect(capped.ok).toBe(true);
        expect(capped.output).toContain('tool_budget_reached');
        expect(capped.output).toContain('do NOT call any more tools');
      }
    } finally {
      turnRefBox.current.close();
      boundedWire.connection.close();
    }

    // Unbounded Leader turns (maxRounds=50) remain unaffected past 2 tool calls
    const leaderCalls: string[] = [];
    const leaderTurnBox: { current?: ReturnType<typeof createAntigravityAcpTurn> } = {};
    const leaderWire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        for (const id of ['l1', 'l2', 'l3']) {
          const reply = await leaderTurnBox.current!.nativeDispatch(id, readTool.id, {
            chapterId: id,
          });
          expect(reply).toEqual({ ok: true, output: `OK:${id}` });
        }
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Leader done.' },
          },
        });
        return { stopReason: 'end_turn' };
      }),
    );
    leaderTurnBox.current = createAntigravityAcpTurn({
      streams: leaderWire.streams,
      profileMcp: true,
      epoch: 0,
      input: acpInput({ mode: 'closure-tools', tools: [readTool], maxRounds: 50 }),
      callbacks: {
        onDelta: () => {},
        onUsage: () => {},
        onVisibleRound: () => {},
        onAssistant: async (batch) => {
          leaderCalls.push(batch.toolCalls[0]!.id);
          const cid = (batch.toolCalls[0]!.arguments as { chapterId: string }).chapterId;
          return [{ id: batch.toolCalls[0]!.id, output: `OK:${cid}`, isError: false }];
        },
      },
      assertCurrent: async () => {},
    });
    try {
      const result = await leaderTurnBox.current.run();
      expect(result.text).toBe('Leader done.');
      expect(leaderCalls).toHaveLength(3);
    } finally {
      leaderTurnBox.current.close();
      leaderWire.connection.close();
    }
  });
});
