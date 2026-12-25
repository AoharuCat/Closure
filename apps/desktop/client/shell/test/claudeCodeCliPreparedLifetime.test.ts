import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { Options, Query, SDKMessage, SDKUserMessage } from '@closure/claude-cli-sdk';
import type { CliPreparedTurn, CliTurnCallbacks, CliTurnInput } from '@closure/shared-contracts';
import { createClaudeCodeCliAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter';
import {
  createClaudeProfile,
  type ClaudeProfile,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import { OwnedClaudeProcesses } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/process';
import type { ClaudeSdk } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/sdkSession';

class Queue implements AsyncIterable<SDKMessage> {
  private values: SDKMessage[] = [];
  private ended = false;
  private failure?: Error;
  private waiting?: () => void;
  push(value: unknown) {
    this.values.push(value as SDKMessage);
    this.waiting?.();
  }
  close() {
    this.ended = true;
    this.waiting?.();
  }
  fail(error: Error) {
    this.failure = error;
    this.close();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (this.values.length) yield this.values.shift()!;
      else if (this.failure) throw this.failure;
      else if (this.ended) return;
      else
        await new Promise<void>((resolve) => {
          this.waiting = resolve;
        });
    }
  }
}
const cleanups: (() => Promise<void>)[] = [],
  records: Record<string, unknown>[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
afterAll(async () => {
  const target = process.env.CLOSURE_CLAUDE_LIFETIME_RECEIPT;
  if (!target) return;
  const directory = path.resolve(
    process.cwd(),
    '../../../../.trellis/tasks/10-11-cli-bridge-claude/research/prepared-success-guard-20261017',
  );
  if (path.dirname(path.resolve(target)) !== directory)
    throw new Error('fixture-receipt-ownership');
  await writeFile(
    target,
    JSON.stringify(
      {
        scope:
          'Real synthetic canonical/owned profile guard and actual owned Node children; SDK/query/version/compatibility are controlled doubles, no Claude model/CLI/account claim.',
        records,
      },
      null,
      2,
    ) + '\n',
  );
});
const callbacks = (): CliTurnCallbacks => ({
  onDelta: vi.fn(),
  onUsage: vi.fn(),
  onVisibleRound: vi.fn(),
  onAssistant: vi.fn(async () => []),
});
async function fixture(oauth = false) {
  const home = await mkdtemp(path.join(tmpdir(), 'closure-claude-lifetime-'));
  await mkdir(path.join(home, '.claude'));
  const file = path.join(home, '.claude', oauth ? '.credentials.json' : 'settings.json');
  const material = oauth
    ? {
        claudeAiOauth: {
          accessToken: 'owned-not-real-oauth',
          refreshToken: 'owned-unused-refresh',
          expiresAt: Date.now() + 3600000,
        },
      }
    : {
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/never-called',
          ANTHROPIC_AUTH_TOKEN: 'owned-not-real-token',
        },
      };
  await writeFile(file, JSON.stringify(material));
  const profiles: ClaudeProfile[] = [],
    leases: CliPreparedTurn[] = [],
    children: ChildProcess[] = [],
    owners: OwnedClaudeProcesses[] = [];
  const queries: { query: Query; closed: boolean; promptCount: number }[] = [];
  let mode: 'complete' | 'wait' | 'fail' = 'complete';
  const sdk = {
    resolveSettings: vi.fn(async () => ({ sources: [], effective: {} })),
    query: ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      const queue = new Queue(),
        index = queries.length,
        record = { query: undefined as unknown as Query, closed: false, promptCount: 0 };
      // A harmless process owned by the real process manager, never a model CLI.
      const child = options.spawnClaudeCodeProcess!({
        command: process.execPath,
        args: ['-e', 'process.stdin.resume();process.stdin.on("end",()=>process.exit(0));'],
        cwd: options.cwd!,
        env: options.env!,
        signal: new AbortController().signal,
      });
      children.push(child as ChildProcess);
      void (async () => {
        for await (const _message of prompt) {
          record.promptCount++;
          queue.push({
            type: 'assistant',
            session_id: 'owned-session-' + index,
            message: {
              id: 'owned-response-' + index,
              model: 'base',
              content: [{ type: 'text', text: mode === 'fail' ? 'partial' : 'complete' }],
              usage: { input_tokens: 6, output_tokens: 4 },
            },
          });
          if (mode === 'fail') queue.fail(new Error('owned-provider-first'));
          else if (mode === 'complete')
            queue.push({
              type: 'result',
              subtype: 'success',
              session_id: 'owned-session-' + index,
              uuid: 'owned-result-' + index,
              result: 'complete',
              usage: { input_tokens: 6, output_tokens: 4 },
              modelUsage: {},
            });
          break;
        }
      })().catch((error) => queue.fail(error as Error));
      const query = {
        [Symbol.asyncIterator]: () => queue[Symbol.asyncIterator](),
        initializationResult: async () => ({
          hooks_applied: true,
          account: { apiProvider: 'firstParty' },
        }),
        supportedModels: async () => [
          { value: 'alias', resolvedModel: 'base', displayName: 'Owned alias' },
        ],
        mcpServerStatus: async () => [],
        interrupt: async () => {
          queue.close();
        },
        close: () => {
          record.closed = true;
          queue.close();
        },
      } as unknown as Query;
      record.query = query;
      queries.push(record);
      return query;
    },
  } as unknown as ClaudeSdk;
  const profileOf = vi.fn(async (reference?: string) => {
    const profile = await createClaudeProfile(reference, { home, env: {} });
    profiles.push(profile);
    return profile;
  });
  const adapter = createClaudeCodeCliAdapter({
    loadSdk: async () => sdk,
    createProfile: profileOf,
    resolveExecutable: async () => 'owned-selected.exe',
    qualifyCompatibility: async () => ({
      identity: 'owned-code-double',
      artifacts: [],
      assertCurrent: async () => undefined,
    }),
    createProcesses: () => {
      const owner = new OwnedClaudeProcesses();
      vi.spyOn(owner, 'command').mockImplementation(async (_executable, args) => ({
        code: 0,
        stdout:
          args[0] === '--version'
            ? '2.1.278'
            : JSON.stringify({ loggedIn: true, apiProvider: 'firstParty', authMethod: 'oauth' }),
      }));
      owners.push(owner);
      return owner;
    },
  });
  const prepare = async (signal?: AbortSignal) => {
    const lease = await adapter.prepareTurn!(
      {
        protocol: 'claude-code-cli',
        executable: 'owned-selected.exe',
        configRef: file,
        modelId: 'alias',
      },
      signal,
    );
    leases.push(lease);
    return lease;
  };
  const input = (scope = 'record-A', signal = new AbortController().signal): CliTurnInput => ({
    protocol: 'claude-code-cli',
    executable: 'owned-selected.exe',
    configRef: file,
    keyId: 'owned',
    modelId: 'alias',
    projectPath: home,
    sessionId: scope,
    requestId: 'owned-request',
    mode: 'text-only',
    system: 'Owned source lifecycle fixture',
    messages: [{ role: 'user', content: 'Owned input' }],
    tools: [],
    maxRounds: 1,
    nativeReference: {
      conversationId: 'owned',
      taskId: scope,
      attemptId: scope,
      originalRequestId: 'owned-request',
    },
    budget: {
      mode: 'cli-observed',
      deadlineMs: Date.now() + 10000,
      maxVisibleRounds: 1,
      reservationTokens: 65536,
    },
    signal,
  });
  cleanups.push(async () => {
    for (const lease of leases) await lease.close().catch(() => undefined);
    for (const owner of owners) await owner.close();
    for (const profile of profiles) await profile.close().catch(() => undefined);
    expect(queries.every((query) => query.closed)).toBe(true);
    for (const child of children) expect(child.exitCode).toBe(0);
    records.push({
      queries: queries.map((query) => ({ closed: query.closed, promptCount: query.promptCount })),
      children: children.map((child) => ({
        pid: child.pid,
        exitCode: child.exitCode,
        signalCode: child.signalCode,
      })),
    });
    if (
      path.dirname(home) !== tmpdir() ||
      !path.basename(home).startsWith('closure-claude-lifetime-')
    )
      throw new Error('owned-root-invalid');
    await rm(home, { recursive: true, force: true });
  });
  return {
    home,
    file,
    material,
    profiles,
    owners,
    children,
    queries,
    profileOf,
    adapter,
    prepare,
    input,
    setMode: (value: typeof mode) => {
      mode = value;
    },
  };
}

it('retains only a successful captured guard while ending query/process and rejecting a second run', async () => {
  const f = await fixture(),
    lease = await f.prepare(),
    profile = f.profiles[0];
  const result = await lease.run(f.input(), callbacks());
  expect(result).toMatchObject({ text: 'complete', usage: { totalTokens: 10 } });
  expect(f.queries.every((query) => query.closed)).toBe(true);
  expect(f.children.every((child) => child.exitCode === 0)).toBe(true);
  await access(profile.cwd);
  await lease.assertCurrent(new AbortController().signal);
  const queryCount = f.queries.length;
  await expect(lease.run(f.input(), callbacks())).rejects.toThrow('prepared-consumed');
  expect(f.queries).toHaveLength(queryCount);
  expect(f.profileOf).toHaveBeenCalledTimes(1);
  await lease.close();
  await lease.close();
  await expect(access(profile.cwd)).rejects.toThrow();
  await expect(lease.assertCurrent(new AbortController().signal)).rejects.toThrow(
    /closed|cancelled/,
  );
});

it.each(['source-token', 'source-replace', 'owned-env', 'owned-oauth'] as const)(
  'refuses %s after success and disposes the captured profile without reselecting',
  async (change) => {
    const f = await fixture(change === 'owned-oauth'),
      lease = await f.prepare(),
      profile = f.profiles[0];
    await lease.run(f.input(), callbacks());
    const before = await readFile(f.file, 'utf8');
    if (change === 'source-token')
      await writeFile(
        f.file,
        JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'changed-owned-token' } }),
      );
    else if (change === 'source-replace') {
      await writeFile(f.file + '.replacement', before);
      await rename(f.file + '.replacement', f.file);
    } else if (change === 'owned-env') profile.env.ANTHROPIC_AUTH_TOKEN = 'changed-owned-token';
    else
      await writeFile(
        path.join(profile.cwd, 'claude/.credentials.json'),
        JSON.stringify({ claudeAiOauth: { accessToken: 'changed-owned-oauth' } }),
      );
    await expect(lease.assertCurrent(new AbortController().signal)).rejects.toThrow(
      /source-changed|owned-config-changed|owned-credentials-changed/,
    );
    await expect(access(profile.cwd)).rejects.toThrow();
    expect(f.profileOf).toHaveBeenCalledTimes(1);
    if (change.startsWith('owned')) expect(await readFile(f.file, 'utf8')).toBe(before);
  },
);

it('detaches completed task cancellation but retains the outer source-scope cancellation', async () => {
  const f = await fixture(),
    outer = new AbortController(),
    oldTask = new AbortController(),
    lease = await f.prepare(outer.signal);
  await lease.run(f.input('record-A', oldTask.signal), callbacks());
  oldTask.abort(new Error('old-task-late-abort'));
  await lease.assertCurrent(new AbortController().signal);
  await access(f.profiles[0].cwd);
  const reason = new Error('outer-author-cancel');
  outer.abort(reason);
  await expect(lease.assertCurrent(new AbortController().signal)).rejects.toBe(reason);
  await lease.close();
  await expect(access(f.profiles[0].cwd)).rejects.toThrow();
});

it('closes failure immediately, preserving partial known usage and no successor guard', async () => {
  const f = await fixture(),
    lease = await f.prepare();
  f.setMode('fail');
  await expect(lease.run(f.input(), callbacks())).rejects.toMatchObject({
    message: 'owned-provider-first',
    usage: { totalTokens: 10 },
    usageComplete: false,
  });
  await expect(access(f.profiles[0].cwd)).rejects.toThrow();
  await expect(lease.assertCurrent(new AbortController().signal)).rejects.toThrow();
});

it('keeps two independent consumed scopes and a live record independent of an old task abort/close', async () => {
  const f = await fixture(),
    first = await f.prepare(),
    oldTask = new AbortController();
  await first.run(f.input('record-A', oldTask.signal), callbacks());
  const second = await f.prepare();
  f.setMode('wait');
  const observed = callbacks(),
    running = second.run(f.input('record-B'), observed);
  await vi.waitFor(() => expect(observed.onUsage).toHaveBeenCalled());
  oldTask.abort(new Error('old-task-done'));
  await first.close();
  await second.assertCurrent(new AbortController().signal);
  await access(f.profiles[1].cwd);
  const rejected = expect(running).rejects.toMatchObject({
    usageComplete: false,
    usage: { totalTokens: 10 },
  });
  await second.close();
  await rejected;
  await expect(access(f.profiles[1].cwd)).rejects.toThrow();
  expect(f.profileOf).toHaveBeenCalledTimes(2);
});

it('isolates two overlapping physical scopes, their task aborts and prompt/result ownership', async () => {
  const f = await fixture(),
    first = await f.prepare(),
    second = await f.prepare();
  f.setMode('wait');
  const firstTask = new AbortController(),
    firstObserved = callbacks(),
    secondObserved = callbacks();
  const firstRun = first.run(f.input('record-A', firstTask.signal), firstObserved),
    secondRun = second.run(f.input('record-B'), secondObserved);
  const firstRejected = expect(firstRun).rejects.toMatchObject({
    message: 'only-record-A-cancel',
    usageComplete: false,
    usage: { totalTokens: 10 },
  });
  const secondRejected = expect(secondRun).rejects.toMatchObject({
    usageComplete: false,
    usage: { totalTokens: 10 },
  });
  await vi.waitFor(() => {
    expect(firstObserved.onUsage).toHaveBeenCalled();
    expect(secondObserved.onUsage).toHaveBeenCalled();
  });
  firstTask.abort(new Error('only-record-A-cancel'));
  await firstRejected;
  await expect(access(f.profiles[0].cwd)).rejects.toThrow();
  await second.assertCurrent(new AbortController().signal);
  expect(f.queries.filter((query) => query.promptCount === 1)).toHaveLength(2);
  await second.close();
  await secondRejected;
  expect(f.profileOf).toHaveBeenCalledTimes(2);
});

it('closes a cancelled active record without retaining its profile or poisoning an independent guard', async () => {
  const f = await fixture(),
    successful = await f.prepare();
  await successful.run(f.input('record-A'), callbacks());
  const failing = await f.prepare(),
    task = new AbortController();
  f.setMode('wait');
  const observed = callbacks();
  const running = failing.run(f.input('record-B', task.signal), observed),
    reason = new Error('owned-current-task-cancel');
  const rejected = expect(running).rejects.toMatchObject({
    message: reason.message,
    usageComplete: false,
    usage: { totalTokens: 10 },
  });
  await vi.waitFor(() => expect(observed.onUsage).toHaveBeenCalled());
  task.abort(reason);
  await rejected;
  await expect(access(f.profiles[1].cwd)).rejects.toThrow();
  await successful.assertCurrent(new AbortController().signal);
});
