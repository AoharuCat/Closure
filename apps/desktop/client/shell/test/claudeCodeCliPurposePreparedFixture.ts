import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { CliTurnInput } from '@closure/shared-contracts';
import { createClaudeCodeCliAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter';
import {
  createClaudeProfile,
  resolveClaudeExecutable,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import { loadClaudeSdk } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/sdkSession';
import { api, cleanup, type FixtureResponse } from './claudeCodeCliQualificationFixture';

export const purposeFacts = {
  synopsis: 'An owned chapter records a brass watch and a witnessed choice.',
  entities: [],
  events: [],
  relationshipEdges: [],
  foreshadowPlanted: [],
  infoGap: [],
};
export const formatResponse = (
  input: Record<string, unknown>,
  id = 'owned-p1b-format',
): FixtureResponse => ({
  text: '',
  stopReason: 'tool_use',
  calls: [{ id, name: 'StructuredOutput', input }],
});

/** Actual CLI/SDK, one captured synthetic settings source; no ambient credential or real endpoint. */
export async function preparedPurposeFixture(
  plan: readonly FixtureResponse[],
  testSdkMaxTurns?: number,
) {
  const remote = await api('text', 'owned-backend-alias', plan);
  const root = await mkdtemp(path.join(tmpdir(), 'closure-purpose-prepared-'));
  cleanup.push(async () => {
    if (
      path.dirname(root) !== tmpdir() ||
      !path.basename(root).startsWith('closure-purpose-prepared-')
    )
      throw new Error('Owned fixture root mismatch');
    await rm(root, { recursive: true, force: true });
  });
  const settings = path.join(root, 'settings.json');
  await writeFile(
    settings,
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: remote.url,
        ANTHROPIC_API_KEY: 'owned-loopback-only',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'owned-backend-alias',
      },
    }),
  );
  const executable = await resolveClaudeExecutable();
  if (!executable) throw new Error('Installed CLI missing');
  const sdk = await loadClaudeSdk();
  const profiles: Awaited<ReturnType<typeof createClaudeProfile>>[] = [];
  const queries: Parameters<typeof sdk.query>[0]['options'][] = [];
  const adapter = createClaudeCodeCliAdapter({
    createProfile: async (reference) => {
      const profile = await createClaudeProfile(reference, { home: root, env: {} });
      profiles.push(profile);
      return profile;
    },
    loadSdk: async () => ({
      ...sdk,
      query: (args) => {
        queries.push(args.options);
        return sdk.query(
          testSdkMaxTurns === undefined || args.options?.outputFormat === undefined
            ? args
            : { ...args, options: { ...args.options, maxTurns: testSdkMaxTurns } },
        );
      },
    }),
  });
  const turn = (extra: Partial<CliTurnInput> = {}): CliTurnInput => ({
    protocol: 'claude-code-cli',
    executable,
    configRef: settings,
    keyId: 'owned-p1b',
    modelId: 'haiku',
    projectPath: root,
    sessionId: 'owned-session',
    requestId: 'owned-p1b-request',
    mode: 'text-only',
    system: 'Owned isolated extraction. Return the chapter facts supplied by this fixture.',
    messages: [
      { role: 'user', content: 'An owned chapter records a brass watch and a witnessed choice.' },
    ],
    tools: [],
    thinking: { level: 'off' },
    maxOutputTokens: 8192,
    maxRounds: 2,
    budget: {
      mode: 'cli-observed',
      maxVisibleRounds: 2,
      deadlineMs: Date.now() + 30_000,
      reservationTokens: 65536,
    },
    nativeReference: {
      conversationId: 'owned-conversation',
      taskId: 'owned-task',
      attemptId: 'owned-attempt',
      originalRequestId: 'owned-p1b-request',
    },
    jsonCompletionAllowance: { version: 1, source: 'decon-p1b-facts' },
    signal: new AbortController().signal,
    ...extra,
  });
  return { root, settings, executable, sdk, adapter, profiles, queries, remote, turn };
}
