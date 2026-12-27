import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const pathStore = new Map<string, string>();
  return {
    app: {
      isPackaged: true,
      getName: vi.fn(() => 'Closure'),
      setName: vi.fn(),
      setPath: vi.fn((key: string, value: string) => {
        pathStore.set(key, value);
      }),
      getPath: vi.fn((key: string) => pathStore.get(key) ?? join(tmpdir(), key)),
    },
    shell: {
      openPath: vi.fn(),
      showItemInFolder: vi.fn(),
      openExternal: vi.fn(),
      trashItem: vi.fn(),
    },
    BrowserWindow: {
      getAllWindows: vi.fn(() => []),
    },
    ipcMain: { handle: vi.fn() },
  };
});

vi.mock('@closure/storage-engine/db', () => ({
  closeDb: vi.fn(),
  isDbOpen: vi.fn(() => true),
  getDb: () => {
    throw new Error('unit test uses mocked repository');
  },
}));

vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  getProject: vi.fn((projectPath: string) =>
    projectPath.includes('registered-book') ? { projectId: '00042' } : undefined,
  ),
}));

import {
  resolveGenerationUsageProjectId,
  setGenerationUsageProjectIdResolver,
  setGenerationUsageSink,
} from '@closure/model-protocols';
import {
  createPinoLogSanitizer,
  sanitizeLogValue,
} from '@closure/shared-contracts/logging/sanitize';
import { parseAcpPromptUsage } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurnHelpers';
import {
  runPrivateProfileBootstrapEntry,
  validatePrivateProfileRoot,
} from '../main/bootstrap/privateProfile';
import { installUsageMeteringProduction } from '../main/ipc/usageIpc';
import { episodeOutlinesUpdateHandler } from '../main/ipc/toolHandlers/episodeOutlinesHandlers';

const tempDirs: string[] = [];

afterEach(() => {
  setGenerationUsageProjectIdResolver(undefined);
  setGenerationUsageSink(undefined);
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('BUG-001: private profile bootstrap graceful exit in background/smoke mode', () => {
  it('writes refusal reason to stderr and exits with code 1 in background/smoke non-vitest mode', () => {
    const stderr: string[] = [];
    const exits: number[] = [];
    const error = new Error(
      'closure-private-profile: root C:\\bad fails realpath containment (junction/symlink ancestry refused)',
    );

    const result = runPrivateProfileBootstrapEntry({
      env: { CLOSURE_BACKGROUND_WINDOW: '1' },
      run: () => {
        throw error;
      },
      stderr: (text) => stderr.push(text),
      exit: (code) => exits.push(code),
    });

    expect(result).toEqual({ active: false });
    expect(exits).toEqual([1]);
    expect(stderr.join('')).toContain('startup refused');
    expect(stderr.join('')).toContain('realpath containment');
  });

  it('supports ORISON_SMOKE=1 and CLOSURE_SMOKE=1 while preserving throw in normal/vitest mode', () => {
    for (const smokeEnv of [{ CLOSURE_SMOKE: '1' }, { ORISON_SMOKE: '1' }] as const) {
      const exits: number[] = [];
      runPrivateProfileBootstrapEntry({
        env: smokeEnv,
        run: () => {
          throw new Error('closure-private-profile: refused');
        },
        stderr: () => {},
        exit: (code) => exits.push(code),
      });
      expect(exits).toEqual([1]);
    }

    expect(() =>
      runPrivateProfileBootstrapEntry({
        env: { CLOSURE_BACKGROUND_WINDOW: '1', VITEST: 'true' },
        run: () => {
          throw new Error('closure-private-profile: refused');
        },
      }),
    ).toThrow(/realpath|refused/);

    expect(() =>
      runPrivateProfileBootstrapEntry({
        env: {},
        run: () => {
          throw new Error('closure-private-profile: refused');
        },
      }),
    ).toThrow(/refused/);

    const root = mkdtempSync(join(tmpdir(), 'closure-pp-fail-closed-'));
    tempDirs.push(root);
    expect(() =>
      validatePrivateProfileRoot(root, {
        platform: 'win32',
        realpathSync: () => 'C:\\redirected-target',
      }),
    ).toThrow(/closure-private-profile: root .* fails realpath containment/);
  });
});

describe('UX-005: LLM usage project attribution & ACP snake_case token mapping', () => {
  it('installUsageMeteringProduction wires projectId resolution without inventing IDs for unregistered dirs', () => {
    installUsageMeteringProduction();
    expect(resolveGenerationUsageProjectId('/projects/registered-book')).toBe('00042');
    expect(resolveGenerationUsageProjectId('/projects/unregistered')).toBeUndefined();
    expect(resolveGenerationUsageProjectId('   ')).toBeUndefined();
  });

  it('parseAcpPromptUsage reads both camelCase and snake_case ACP fields without fabricating missing counts', () => {
    expect(
      parseAcpPromptUsage({
        input_tokens: 120,
        output_tokens: 45,
        thought_tokens: 10,
        cached_read_tokens: 30,
        cached_write_tokens: 5,
      } as never),
    ).toEqual({
      promptTokens: 120,
      completionTokens: 45,
      thinkingTokens: 10,
      cacheReadTokens: 30,
      cacheWriteTokens: 5,
    });

    expect(
      parseAcpPromptUsage({
        inputTokens: 200,
        input_tokens: 999,
        output_tokens: 50,
      } as never),
    ).toEqual({
      promptTokens: 200,
      completionTokens: 50,
    });

    expect(() => parseAcpPromptUsage({ input_tokens: -1 } as never)).toThrow(
      'cli-acp-usage-invalid',
    );
  });
});

describe('UX-015: episodeOutlinesHandlers clarifies 0-based index contract', () => {
  it('explains 0-based episode index in validation and empty-action prompts', async () => {
    const emptyRes = await episodeOutlinesUpdateHandler({
      params: { actions: [] },
      projectDir: '/proj',
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(emptyRes.output).toContain('index 从 0 开始、第 1 集为 0');

    const invalidRes = await episodeOutlinesUpdateHandler({
      params: { actions: [{ op: 'add_episode', episode: { id: 'ep-0', index: 0 } }] },
      projectDir: '/proj',
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(invalidRes.output).toContain('index 从 0 开始、第 1 集为 0');
  });
});

describe('OBS-001: log sanitizer preserves structured error codes while redacting secrets/prose', () => {
  const opts = {
    knownSecrets: ['my-opaque-secret-token-xyz'],
    eventNames: ['research precheck: attempt failed'],
  };

  it('keeps structured technical error codes and SQLite reason prefixes without leaking dynamic tails', () => {
    const cases: Array<[string, string]> = [
      [
        'core-port-unregistered:dbRuntimePorts.globalMaterialPublication.readGlobalMaterialPublication',
        'core-port-unregistered:dbRuntimePorts.globalMaterialPublication.readGlobalMaterialPublication',
      ],
      ['native-chapter-source-occurrence-unsettled', 'native-chapter-source-occurrence-unsettled'],
      ['SQLITE_ERROR: no such column: secret_novel_col', 'SQLITE_ERROR: no such column'],
      ['SQLITE_BUSY', 'SQLITE_BUSY'],
      ['EBUSY', 'EBUSY'],
      ['CUSTOM_DETAILS_SCHEMA_INVALID', 'CUSTOM_DETAILS_SCHEMA_INVALID'],
      ['cli-acp-input-transfer-unqualified', 'cli-acp-input-transfer-unqualified'],
    ];

    for (const [input, expected] of cases) {
      const projected = sanitizeLogValue({ err: new Error(input) }, opts) as {
        err: { message: string };
      };
      expect(projected.err.message).toBe(expected);
      expect(sanitizeLogValue({ err: input }, opts)).toEqual({ err: expected });
    }
  });

  it('still omits free-form text, embedded secrets, credentials, and unknown tokens', () => {
    const sanitizer = createPinoLogSanitizer(opts);
    const unsafe = [
      'RAW_ERROR_CONTENT_SENTINEL',
      'REJECTION_SECRET_SENTINEL',
      'unhandledRejection',
      'core-port-unregistered:my-opaque-secret-token-xyz',
      'core-port-unregistered:sk-proj-AbCd12345678901234567890',
      'chapter prose leaked here',
    ];
    for (const input of unsafe) {
      const serialized = sanitizer.serializers.err(new Error(input)) as { message: string };
      expect(serialized.message).toBe('[content omitted]');
      expect(JSON.stringify(serialized)).not.toContain(input);
    }
  });
});
