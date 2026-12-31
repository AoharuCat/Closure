import { afterAll, describe, expect, it } from 'vitest';
import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Options, SDKUserMessage } from '@closure/claude-cli-sdk';
import { resolveClaudeExecutable } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import { loadClaudeSdk } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/sdkSession';
import { probeClaudeCompatibility } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/compatibilityProbe';
import { qualifyClaudeCompatibility } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/compatibility';
import type { ChildProcess } from 'node:child_process';

const processes: {
  case: string;
  children: { pid?: number; exitCode: number | null; signalCode: NodeJS.Signals | null }[];
}[] = [];
function closed(name: string, children: ChildProcess[]): void {
  processes.push({
    case: name,
    children: children.map((child) => ({
      pid: child.pid,
      exitCode: child.exitCode,
      signalCode: child.signalCode,
    })),
  });
  for (const child of children)
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
}
afterAll(async () => {
  if (!process.env.CLOSURE_CLAUDE_COMPAT_RECEIPT) return;
  const directory = path.resolve(process.cwd(), '../../../../tmp/claude-compat-receipts');
  const file = path.resolve(process.env.CLOSURE_CLAUDE_COMPAT_RECEIPT);
  if (path.dirname(file) !== directory) throw new Error('fixture-receipt-ownership');
  await mkdir(directory, { recursive: true });
  await writeFile(
    file,
    JSON.stringify({ kind: 'credential-isolated-installed-sdk', processes }, null, 2) + '\n',
  );
});

describe.runIf(process.env.CLOSURE_CLAUDE_LOOPBACK_TEST === '1')(
  'installed SDK/CLI automatic conformance without a user endpoint',
  () => {
    it('qualifies actual hooks, closed dynamic MCP, original PNG, two structured responses and builtin denial with optional fields', async () => {
      const executable = await resolveClaudeExecutable();
      expect(executable).toBeTruthy();
      const sdk = await loadClaudeSdk();
      const children: ChildProcess[] = [],
        options: Options[] = [];
      const observed = {
        ...sdk,
        query: (args: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }) => {
          const selected = args.options!;
          options.push(selected);
          const spawn = selected.spawnClaudeCodeProcess!;
          return sdk.query({
            ...args,
            options: {
              ...selected,
              spawnClaudeCodeProcess: (value) => {
                const child = spawn(value);
                children.push(child as ChildProcess);
                return child;
              },
            },
          });
        },
      };
      const qualified = await qualifyClaudeCompatibility(
        executable!,
        observed,
        new AbortController().signal,
      );
      expect(qualified.artifacts).toHaveLength(4);
      expect(qualified.artifacts[3]).toMatch(/[/\\]dist[/\\]esm[/\\]types\.js$/);
      expect(
        (await qualifyClaudeCompatibility(executable!, observed, new AbortController().signal))
          .identity,
      ).toBe(qualified.identity);
      expect(options).toHaveLength(2);
      for (const selected of options) {
        expect(selected).toMatchObject({
          tools: [],
          allowedTools: [],
          plugins: [],
          skills: [],
          agents: {},
          settingSources: [],
          strictMcpConfig: true,
          persistSession: false,
        });
        expect(selected.env?.ANTHROPIC_API_KEY).toMatch(/^closure-local-compatibility-[a-f0-9-]+$/);
        expect(selected.env?.ANTHROPIC_BASE_URL).toMatch(
          /^http:\/\/127\.0\.0\.1:\d+\/closure-image-[a-f0-9]{64}$/,
        );
      }
      expect(children.length).toBe(2);
      closed('positive-optional-fields-cache', children);
      await expect(access(options[0].cwd!)).rejects.toThrow();
    }, 35_000);

    it('refuses an SDK/CLI regression that exposes a builtin outside the closed face', async () => {
      const executable = await resolveClaudeExecutable();
      const sdk = await loadClaudeSdk();
      const children: ChildProcess[] = [];
      const broken = {
        ...sdk,
        query: (args: Parameters<typeof sdk.query>[0]) => {
          const spawn = args.options!.spawnClaudeCodeProcess!;
          return sdk.query({
            ...args,
            options: {
              ...args.options,
              tools: ['Bash'],
              spawnClaudeCodeProcess: (value) => {
                const child = spawn(value);
                children.push(child as ChildProcess);
                return child;
              },
            },
          });
        },
      };
      await expect(
        probeClaudeCompatibility(executable!, broken, new AbortController().signal),
      ).rejects.toThrow(/unexpected-visible-tool|tool-face|image-request-tools-mismatch/);
      expect(children).toHaveLength(1);
      closed('builtin-face-regression', children);
    }, 35_000);

    it.each([false, 'true'])(
      'refuses a required hooks acknowledgment regression (%s) before input; all owned CLI processes exit',
      async (acknowledgment) => {
        const executable = await resolveClaudeExecutable();
        const sdk = await loadClaudeSdk();
        const children: ChildProcess[] = [];
        const broken = {
          ...sdk,
          query: (args: Parameters<typeof sdk.query>[0]) => {
            const spawn = args.options!.spawnClaudeCodeProcess!;
            const query = sdk.query({
              ...args,
              options: {
                ...args.options,
                spawnClaudeCodeProcess: (value) => {
                  const child = spawn(value);
                  children.push(child as ChildProcess);
                  return child;
                },
              },
            });
            const initialize = query.initializationResult.bind(query);
            query.initializationResult = async () =>
              ({ ...(await initialize()), hooks_applied: acknowledgment }) as Awaited<
                ReturnType<typeof initialize>
              >;
            return query;
          },
        };
        await expect(
          probeClaudeCompatibility(executable!, broken, new AbortController().signal),
        ).rejects.toThrow('hooks-not-applied');
        expect(children).toHaveLength(1);
        closed('hooks-' + acknowledgment, children);
      },
      35_000,
    );

    it('refuses a required original-image transport regression', async () => {
      const executable = await resolveClaudeExecutable();
      const sdk = await loadClaudeSdk();
      const children: ChildProcess[] = [];
      const broken = {
        ...sdk,
        query: (args: Parameters<typeof sdk.query>[0]) => {
          const spawn = args.options!.spawnClaudeCodeProcess!;
          const original = args.prompt as AsyncIterable<SDKUserMessage>;
          async function* missingImage(): AsyncGenerator<SDKUserMessage, void, unknown> {
            for await (const user of original) {
              if (user.message.role !== 'user' || !Array.isArray(user.message.content)) {
                yield user;
                continue;
              }
              yield {
                ...user,
                message: {
                  ...user.message,
                  content: user.message.content.filter((part) => part.type !== 'image'),
                },
              };
            }
          }
          return sdk.query({
            ...args,
            prompt: missingImage(),
            options: {
              ...args.options,
              spawnClaudeCodeProcess: (value) => {
                const child = spawn(value);
                children.push(child as ChildProcess);
                return child;
              },
            },
          });
        },
      };
      await expect(
        probeClaudeCompatibility(executable!, broken, new AbortController().signal),
      ).rejects.toThrow('image-request-image-missing');
      expect(children).toHaveLength(1);
      closed('original-image-regression', children);
    }, 35_000);

    it('keeps cancellation during an actual pending local SDK request and exits only owned processes', async () => {
      const executable = await resolveClaudeExecutable();
      const sdk = await loadClaudeSdk();
      const children: ChildProcess[] = [];
      const controller = new AbortController(),
        reason = new Error('owned-compatibility-stop');
      const cancelling = {
        ...sdk,
        query: (args: Parameters<typeof sdk.query>[0]) => {
          const spawn = args.options!.spawnClaudeCodeProcess!;
          const query = sdk.query({
            ...args,
            options: {
              ...args.options,
              spawnClaudeCodeProcess: (value) => {
                const child = spawn(value);
                children.push(child as ChildProcess);
                return child;
              },
            },
          });
          const initialize = query.initializationResult.bind(query);
          query.initializationResult = async () => {
            const result = await initialize();
            controller.abort(reason);
            return result;
          };
          return query;
        },
      };
      await expect(
        probeClaudeCompatibility(executable!, cancelling, controller.signal),
      ).rejects.toBe(reason);
      expect(children).toHaveLength(1);
      closed('cancellation', children);
    }, 35_000);

    it('refuses loss of committed roles/tool errors/author choices instead of certifying a context-breaking update', async () => {
      const executable = await resolveClaudeExecutable();
      const sdk = await loadClaudeSdk();
      const children: ChildProcess[] = [];
      const broken = {
        ...sdk,
        query: (args: Parameters<typeof sdk.query>[0]) => {
          const spawn = args.options!.spawnClaudeCodeProcess!;
          const original = args.prompt as AsyncIterable<SDKUserMessage>;
          async function* missingHistory(): AsyncGenerator<SDKUserMessage, void, unknown> {
            for await (const user of original) {
              if (user.message.role !== 'user' || !Array.isArray(user.message.content)) {
                yield user;
                continue;
              }
              yield {
                ...user,
                message: {
                  ...user.message,
                  content: user.message.content.filter(
                    (part) =>
                      part.type !== 'text' || !part.text.includes('committedNativeTranscript'),
                  ),
                },
              };
            }
          }
          return sdk.query({
            ...args,
            prompt: missingHistory(),
            options: {
              ...args.options,
              spawnClaudeCodeProcess: (value) => {
                const child = spawn(value);
                children.push(child as ChildProcess);
                return child;
              },
            },
          });
        },
      };
      await expect(
        probeClaudeCompatibility(executable!, broken, new AbortController().signal),
      ).rejects.toThrow('compatibility-history');
      expect(children).toHaveLength(1);
      closed('committed-history-regression', children);
    }, 35_000);
  },
);
