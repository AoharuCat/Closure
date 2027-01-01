import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { ResolvedModel } from '@closure/shared-contracts';
import type { ChildProcess } from 'node:child_process';

const state = vi.hoisted(() => ({
  root: '',
  executable: '',
  settings: '',
  resize: vi.fn(),
  effect: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  app: { isPackaged: false, getPath: () => state.root },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
  nativeImage: { createFromBuffer: (bytes: Buffer) => decodePng(bytes) },
}));
vi.mock('../main/runtime/cliBridge/antigravityAdapter', () => ({
  installAntigravityCliAdapter: () => {},
}));
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter', async (original) => ({
  ...(await original<
    typeof import('@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter')
  >()),
  installClaudeCodeCliAdapter: () => {},
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/ipc/toolExecution', () => ({
  handleToolExecute: (...args: unknown[]) => {
    state.effect(...args);
    throw new Error('no image test effects');
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/shell-core/config/configPathsAndSecrets')>()),
  encrypt: () => {
    throw new Error('no real credentials');
  },
  decrypt: () => {
    throw new Error('no real credentials');
  },
}));
vi.mock('../main/ipc/modelGatewayIpc', async (original) => ({
  ...(await original<typeof import('../main/ipc/modelGatewayIpc')>()),
  resolveModel: () => {
    throw new Error('only exact declared model');
  },
}));

import { registerAgentIpc } from '../main/ipc/agentIpc';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { createClaudeCodeCliAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter';
import {
  createClaudeProfile,
  resolveClaudeExecutable,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import { createClaudeImageTransport } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/imageTransport';
import { loadClaudeSdk } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/sdkSession';
import { OwnedClaudeProcesses } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/process';
import { api } from './claudeCodeCliQualificationFixture';
import { rmBestEffort } from './rmBestEffort';

// Decoder double checks actual PNG CRCs and inflated pixel layout; it never
// qualifies the platform decoder or another format. Preparation itself is real.
const crcTable = Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function decodePng(bytes: Buffer) {
  if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    throw new Error('invalid PNG');
  let offset = 8,
    width = 0,
    height = 0,
    channels = 0,
    depth = 0,
    ended = false;
  const data: Buffer[] = [];
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset),
      end = offset + 8 + length;
    if (end + 4 > bytes.length) throw new Error('invalid PNG length');
    let crc = 0xffffffff;
    for (const byte of bytes.subarray(offset + 4, end))
      crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    if ((crc ^ 0xffffffff) >>> 0 !== bytes.readUInt32BE(end)) throw new Error('invalid PNG CRC');
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    if (kind === 'IHDR') {
      width = bytes.readUInt32BE(offset + 8);
      height = bytes.readUInt32BE(offset + 12);
      depth = bytes[offset + 16];
      channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[bytes[offset + 17]];
    }
    if (kind === 'IDAT') data.push(bytes.subarray(offset + 8, end));
    if (kind === 'IEND') ended = true;
    offset = end + 4;
  }
  if (
    !ended ||
    !width ||
    !height ||
    !channels ||
    inflateSync(Buffer.concat(data), { maxOutputLength: 64 * 1024 * 1024 }).length !==
      height * (Math.ceil((width * channels * depth) / 8) + 1)
  )
    throw new Error('invalid PNG pixels');
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    resize: state.resize,
    toPNG: () => {
      throw new Error('original may not reencode');
    },
  };
}
const repo = path.resolve(import.meta.dirname, '../../../../..'),
  enabled = process.env.CLOSURE_CLAUDE_LOOPBACK_TEST === '1';
const records: Record<string, unknown>[] = [];
let host: ClosureDialogueHost | undefined, unregister: (() => void) | undefined;
const children = new Set<ChildProcess>();
beforeEach(() => {
  state.root = mkdtempSync(path.join(tmpdir(), 'closure-claude-native-original-'));
  allowPath(state.root);
  state.resize.mockClear();
  state.effect.mockClear();
  registerAgentIpc(() => null);
});
afterEach(async () => {
  await host?.close();
  host = undefined;
  unregister?.();
  unregister = undefined;
  const { closeDb } = await import('@closure/storage-engine/db');
  closeDb();
  for (const child of children)
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  records.push({
    processes: [...children].map((child) => ({
      pid: child.pid,
      exitCode: child.exitCode,
      signalCode: child.signalCode,
    })),
  });
  children.clear();
  revokePath(state.root);
  rmBestEffort(state.root);
});
afterAll(() => {
  if (enabled && process.env.CLOSURE_LIVE_RECEIPTS_PATH)
    writeFileSync(
      path.resolve(repo, process.env.CLOSURE_LIVE_RECEIPTS_PATH),
      JSON.stringify(
        {
          scope:
            'Real native SQLite/main source/consent/media gates + actual prepared installed SDK. PNG decoder is a constrained CRC/pixel double, not platform decode qualification.',
          records,
        },
        null,
        2,
      ) + '\n',
    );
});
describe.runIf(enabled)('real native Claude original image release', () => {
  it.each(['exact-cold', 'late-source'] as const)(
    'keeps %s source/held facts through real native admission and installed SDK',
    async (kind) => {
      const remote = await api('text'),
        sdk = await loadClaudeSdk();
      const large = readFileSync(
        path.resolve(repo, process.env.CLOSURE_LARGE_PNG_FIXTURE ?? 'large-fixture.png'),
      );
      const small = readFileSync(
        path.resolve(repo, process.env.CLOSURE_SMALL_PNG_FIXTURE ?? 'small-fixture.png'),
      );
      const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
      mkdirSync(path.join(state.root, 'images'));
      writeFileSync(path.join(state.root, 'images/history.png'), large);
      writeFileSync(path.join(state.root, 'images/current.png'), small);
      state.executable = (await resolveClaudeExecutable())!;
      expect(state.executable).toBeTruthy();
      state.settings = path.join(state.root, 'owned-settings.json');
      writeFileSync(
        state.settings,
        JSON.stringify({
          env: { ANTHROPIC_BASE_URL: remote.url, ANTHROPIC_API_KEY: 'owned-native-image-key' },
        }),
      );
      let releases = 0;
      unregister = registerCliProviderAdapter(
        createClaudeCodeCliAdapter({
          createProfile: (reference) =>
            createClaudeProfile(reference, { home: state.root, env: {} }),
          createProcesses: () => {
            const owned = new OwnedClaudeProcesses(),
              spawn = owned.spawn;
            owned.spawn = (options) => {
              const child = spawn(options);
              children.add(child as ChildProcess);
              return child;
            };
            return owned;
          },
          loadSdk: async () => ({
            ...sdk,
            query: (args) => {
              const spawn = args.options!.spawnClaudeCodeProcess!;
              return sdk.query({
                ...args,
                options: {
                  ...args.options,
                  spawnClaudeCodeProcess: (options) => {
                    const child = spawn(options);
                    children.add(child as ChildProcess);
                    return child;
                  },
                },
              });
            },
          }),
          createImageTransport: (options) =>
            createClaudeImageTransport({
              ...options,
              admitMedia: async () => {
                if (++releases === 2 && kind === 'late-source')
                  writeFileSync(
                    path.join(state.root, 'images/history.png'),
                    'changed after connection',
                  );
                await options.admitMedia();
              },
            }),
        }),
      );
      const modelRef = { keyId: 'owned-native-image', modelId: 'haiku' };
      const hostOptions: Parameters<typeof openClosureDialogueHost>[0] = {
        projectPath: state.root,
        gateway: createGatewayModels({
          gatewayDispatch: async () => {
            throw new Error('no API model/relay');
          },
        }),
        resolveExternalModel: (ref) =>
          ({
            ...ref,
            protocol: 'claude-code-cli',
            cliExecutable: state.executable,
            cliConfigRef: state.settings,
            configuredMaxOutputTokens: 512,
            vision: true,
          }) as ResolvedModel,
        resolveExternalTurnMode: () => 'text-only',
        qualifyExternalTurn: () => undefined,
        runBudgetPlans: {
          resolve: (id) => (id === 'original' ? { ceilingTokens: 65536 } : undefined),
        },
      };
      host = await openClosureDialogueHost(hostOptions);
      const reference = (file: string, bytes: Buffer) => ({
        type: 'image-reference' as const,
        path: file,
        sha256: sha(bytes),
        expectedBytes: bytes.length,
      });
      const input: Parameters<typeof host.ports.runNativeOneShot>[0] = {
        projectPath: state.root,
        source: 'claude-native-original-fixture',
        invocationKey: 'owned-author-image',
        attempt: 1,
        modelRef,
        userContent: [
          { type: 'text', text: 'Use both original images.' },
          reference('images/current.png', small),
        ],
        history: [{ role: 'user', content: [reference('images/history.png', large)] }],
        runPlan: { planId: 'original' },
      };
      const running = host.ports.runNativeOneShot(input);
      if (kind === 'exact-cold')
        expect(await running).toMatchObject({ content: 'local fixture complete', modelRef });
      else await expect(running).rejects.toThrow(/source|identity|unanswered|aborted/);
      const db = new Database(path.join(state.root, '.orison/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        const attempts = db
          .prepare('SELECT status,outcome_json,usage_json FROM closure_pi_attempts ORDER BY rowid')
          .all() as { status: string; outcome_json: string; usage_json: string | null }[];
        expect(attempts).toHaveLength(1);
        if (kind === 'exact-cold') {
          expect(remote.requests).toHaveLength(1);
          expect(attempts[0].status).toBe('settled');
          const images = (remote.requests[0].messages ?? [])
            .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
            .filter((part) => part.type === 'image') as {
            source: { data: string; media_type: string };
          }[];
          expect(images.map((part) => sha(Buffer.from(part.source.data, 'base64')))).toEqual([
            sha(large),
            sha(small),
          ]);
          expect(images.map((part) => part.source.media_type)).toEqual(['image/png', 'image/png']);
          records.push({
            case: kind,
            imageBytes: [large.length, small.length],
            hashes: [sha(large), sha(small)],
            mediaReleases: releases,
            attemptStatus: attempts[0].status,
          });
          await host.close();
          host = await openClosureDialogueHost(hostOptions);
          expect(await host.ports.runNativeOneShot(input)).toMatchObject({
            replayed: true,
            content: 'local fixture complete',
          });
          expect(remote.requests).toHaveLength(1);
          expect(
            db
              .prepare(
                'SELECT status,outcome_json,usage_json FROM closure_pi_attempts ORDER BY rowid',
              )
              .all(),
          ).toEqual(attempts);
        } else {
          expect(remote.requests).toHaveLength(0);
          expect(attempts[0].status).not.toBe('settled');
          const budget = JSON.parse(attempts[0].outcome_json).runBudget;
          expect(budget.reservedTokens).toBeGreaterThan(0);
          expect(budget.settledTokens).toBeUndefined();
          expect(attempts[0].usage_json).toBeNull();
          records.push({
            case: kind,
            mediaReleases: releases,
            attemptStatus: attempts[0].status,
            reservedTokens: budget.reservedTokens,
            usageKnown: false,
          });
        }
        expect(state.resize).not.toHaveBeenCalled();
        expect(state.effect).not.toHaveBeenCalled();
      } finally {
        db.close();
      }
    },
    60000,
  );
});
