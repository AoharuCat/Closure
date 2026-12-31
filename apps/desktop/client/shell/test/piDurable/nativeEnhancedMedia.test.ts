import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  enhancedGenerationConfigSchema,
  nativeReadContextSchema,
  type DecisionRequest,
  type DecisionResult,
} from '@closure/shared-contracts';
import {
  prepareNativeEnhancedMedia,
  classifyNativeEnhancedInputMedia,
} from '../../main/runtime/piDurable/nativeEnhancedMedia';
import { encodeNativeImageReference } from '@closure/pi-runtime-host/runtime/piDurable/nativeGenerationTransport';
import {
  withNativeEnhancedSolverVisibility,
  assertNativeEnhancedHistoryVisible,
} from '../../main/runtime/piDurable/nativeEnhancedVisibility';
import { readFileHandler } from '../../main/ipc/toolHandlers/fileHandlers';
import { rmBestEffort } from './piDurableFixture';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import type { NativeEnhancedCapture } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCapture';
import type { NativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';

// The test runner is Electron RUN_AS_NODE. Bridge decoding to real Electron main
// rather than claiming a mock pixel decoder passed. The production validator
// still receives actual nativeImage size/empty facts for these exact bytes.
vi.mock('electron', () => {
  const proven = new Map<string, { empty: boolean; size: { width: number; height: number } }>();
  const allowedOsEnvKeys = new Set([
    'path',
    'pathext',
    'systemdrive',
    'systemroot',
    'windir',
    'comspec',
    'programdata',
    'allusersprofile',
    'programfiles',
    'programfiles(x86)',
    'programw6432',
    'commonprogramfiles',
    'commonprogramfiles(x86)',
    'commonprogramw6432',
    'driverdata',
    'public',
    'computername',
    'username',
    'userdomain',
    'userdomain_roamingprofile',
    'logonserver',
    'os',
    'number_of_processors',
    'processor_architecture',
    'processor_identifier',
    'processor_level',
    'processor_revision',
    'sessionname',
    'homedrive',
    'homepath',
    'display',
    'xauthority',
    'wayland_display',
    'xdg_runtime_dir',
    'dbus_session_bus_address',
    'lang',
    'lc_all',
    'lc_ctype',
    'ssl_cert_file',
    'ssl_cert_dir',
    'ci',
  ]);
  return {
    nativeImage: {
      createFromBuffer: (bytes: Buffer) => {
        const key = bytes.toString('base64');
        const existing = proven.get(key);
        if (existing) return { isEmpty: () => existing.empty, getSize: () => existing.size };
        const env: NodeJS.ProcessEnv = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (v !== undefined && allowedOsEnvKeys.has(k.toLowerCase())) env[k] = v;
        }
        const profileDir = path.join(root, 'decoder-profile');
        const tmpDir = path.join(root, 'decoder-tmp');
        mkdirSync(profileDir, { recursive: true });
        mkdirSync(tmpDir, { recursive: true });
        const winRealProfile =
          process.platform === 'win32' && env.HOMEDRIVE && env.HOMEPATH
            ? path.win32.join(env.HOMEDRIVE, env.HOMEPATH)
            : undefined;
        const useRealWinProfile =
          Boolean(winRealProfile) &&
          existsSync(path.win32.join(winRealProfile!, 'AppData', 'Roaming')) &&
          existsSync(path.win32.join(winRealProfile!, 'AppData', 'Local'));
        if (useRealWinProfile) {
          env.HOME = winRealProfile;
          env.USERPROFILE = winRealProfile;
          env.APPDATA = path.win32.join(winRealProfile!, 'AppData', 'Roaming');
          env.LOCALAPPDATA = path.win32.join(winRealProfile!, 'AppData', 'Local');
        } else {
          const homeDir = path.join(root, 'decoder-home');
          mkdirSync(homeDir, { recursive: true });
          if (process.platform === 'win32') {
            mkdirSync(path.join(homeDir, 'AppData', 'Roaming'), { recursive: true });
            mkdirSync(path.join(homeDir, 'AppData', 'Local'), { recursive: true });
          }
          env.HOME = homeDir;
          env.USERPROFILE = homeDir;
          env.APPDATA = path.join(homeDir, 'AppData', 'Roaming');
          env.LOCALAPPDATA = path.join(homeDir, 'AppData', 'Local');
        }
        env.TEMP = tmpDir;
        env.TMP = tmpDir;
        const outPath = path.join(root, `decoder-out-${proven.size}.json`);
        const tracePath = path.join(root, `decoder-trace-${proven.size}.log`);
        const chromeLogPath = path.join(root, `decoder-chrome-${proven.size}.log`);
        env.CLOSURE_NATIVE_DECODE_PROFILE = profileDir;
        env.CLOSURE_NATIVE_DECODE_BYTES = bytes.toString('base64');
        env.CLOSURE_NATIVE_DECODE_OUT = outPath;
        env.CLOSURE_NATIVE_DECODE_TRACE = tracePath;
        const platformArgs =
          process.platform === 'linux'
            ? ['--no-sandbox', '--disable-gpu', `--user-data-dir=${profileDir}`]
            : process.platform === 'win32' && process.env.CI
              ? [
                  `--user-data-dir=${profileDir}`,
                  '--enable-logging',
                  `--log-file=${chromeLogPath}`,
                  '--v=1',
                ]
              : [`--user-data-dir=${profileDir}`];
        const decoded = spawnSync(
          process.execPath,
          [
            path.join(process.cwd(), 'test/piDurable/nativeEnhancedMediaDecode.cjs'),
            ...platformArgs,
          ],
          { env, encoding: 'utf8', windowsHide: true, timeout: 30_000 },
        );
        if (decoded.error) {
          console.error('[nativeEnhancedMedia] decoder spawn error:', decoded.error);
          throw decoded.error;
        }
        const filePayload = existsSync(outPath) ? readFileSync(outPath, 'utf8').trim() : '';
        const line = decoded.stdout
          .split(/\r?\n/)
          .find((value) => value.startsWith('native-image:'));
        const jsonPayload = filePayload || (line ? line.slice('native-image:'.length) : '');
        if (decoded.status !== 0 || !jsonPayload) {
          const trace = existsSync(tracePath)
            ? readFileSync(tracePath, 'utf8').trim().replace(/\r?\n/g, ',')
            : 'none';
          const chromeLog = existsSync(chromeLogPath)
            ? readFileSync(chromeLogPath, 'utf8').slice(-2000).trim()
            : '';
          const defaultAsar = path.join(
            path.dirname(process.execPath),
            'resources',
            'default_app.asar',
          );
          const asarInfo = existsSync(defaultAsar)
            ? `size=${statSync(defaultAsar).size}`
            : 'missing';
          const verProbe =
            process.platform === 'win32' && process.env.CI
              ? spawnSync(process.execPath, ['--version'], {
                  env,
                  encoding: 'utf8',
                  windowsHide: true,
                  timeout: 10_000,
                })
              : undefined;
          const probeInfo = verProbe
            ? `:verProbe=status:${String(verProbe.status)}:out:${JSON.stringify(verProbe.stdout?.trim() ?? '')}:err:${JSON.stringify(verProbe.stderr?.trim() ?? '')}`
            : '';
          const msg = `actual-electron-decoder:status=${String(decoded.status)}:signal=${String(decoded.signal)}:trace=${trace}:asar=${asarInfo}:realWinProfile=${String(useRealWinProfile)}${probeInfo}:stderr=${decoded.stderr}:stdout=${decoded.stdout}${chromeLog ? `:chromeLog=${chromeLog}` : ''}`;
          console.error('[nativeEnhancedMedia]', msg);
          throw new Error(msg);
        }
        const result = JSON.parse(jsonPayload);
        proven.set(key, result);
        return { isEmpty: () => result.empty, getSize: () => result.size };
      },
    },
  };
});
vi.mock('../../main/db/mentionLedgerDegrade', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../main/db/mentionLedgerDegrade')>()),
  degradeMentionLedgerForChapterFile: async () => {},
}));
vi.mock('@closure/shell-core/core/toolNotify', () => ({
  notifyUI: () => {},
  registerShadowWorkspaceNotifyChecker: () => {},
}));
const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'native-enhanced-media-')));
allowPath(root);
afterAll(() => {
  revokePath(root);
  rmBestEffort(root);
});
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP4z8DwH4QZoPR/AEPOB/n6gUr9AAAAAElFTkSuQmCC';
const bytes = Buffer.from(png, 'base64'),
  sha = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
function media() {
  return prepareNativeEnhancedMedia({
    projectPath: root,
    sessionId: 'native-original',
    original: JSON.stringify({
      systemPrompt: 'original system',
      content: [
        { type: 'text', text: 'Use the actual picture.' },
        { type: 'image', data: png, mimeType: 'image/png' },
      ],
      history: [],
    }),
  });
}
function capture(): NativeEnhancedCapture {
  const selection = {
    modelRef: { keyId: 'judge', modelId: 'gemini-decision-1' },
    connection: {
      backend: 'google-decisions' as const,
      endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
    },
  };
  return {
    version: 1,
    generators: [],
    evaluator: selection,
    classifier: selection,
    config: enhancedGenerationConfigSchema.parse({
      sexAuto: { enabled: true, threshold: 'S4' },
      classifier: selection.modelRef,
      evaluator: selection.modelRef,
    }),
  };
}
function state(): NativeEnhancedGoalState {
  return {
    ref: {
      operation: { projectPath: root, sessionId: 'native-original', originalRequestId: 'original' },
      goalKey: 'goal',
    },
    family: 'chat',
    originalSha256: sha('original'),
    completed: false,
    stage: 'normal',
    effective: false,
    rejectedHashes: [],
    classificationReferences: [],
    normalAttempts: 1,
    solverAttempts: 0,
    continueActionIds: [],
    publication: { status: 'pending' },
  };
}
describe('native original image and solver source boundaries', () => {
  it('decodes the actual native image into an image input and removes base64 from requirement text', () => {
    const prepared = media();
    expect(prepared.images).toHaveLength(1);
    expect(prepared.images[0]!.input).toEqual({
      type: 'image',
      image: { b64Json: png, mimeType: 'image/png' },
    });
    expect(prepared.text).toContain('Use the actual picture.');
    expect(prepared.text).not.toContain(png);
    expect(prepared.images[0]!.sha256).toBe(sha(bytes));
  });
  it('reopens an authorized frozen image reference and rejects replacement before the next decision', () => {
    const file = path.join(root, 'picture.png');
    writeFileSync(file, bytes);
    const reference = encodeNativeImageReference(
      {
        type: 'image-reference',
        path: 'picture.png',
        sha256: sha(bytes),
        expectedBytes: bytes.length,
      },
      root,
      'native-original',
    );
    const prepared = prepareNativeEnhancedMedia({
      projectPath: root,
      sessionId: 'native-original',
      original: JSON.stringify({ content: [reference] }),
    });
    prepared.assertCurrent();
    writeFileSync(file, 'replacement');
    expect(() => prepared.assertCurrent()).toThrow('source-changed');
    expect(() =>
      prepareNativeEnhancedMedia({
        projectPath: root,
        sessionId: 'other-original',
        original: JSON.stringify({ content: [reference] }),
      }),
    ).toThrow('original-binding');
  });
  it('classifies actual image bytes on the original operation, latches and reuses only its proven private input observation', async () => {
    const prepared = media(),
      goal = state();
    const execute = vi.fn(
      async (request: DecisionRequest): Promise<DecisionResult> => ({
        ...request,
        answers: [
          { id: 'sex', type: 'choice', value: 'S4' },
          { id: 'violence', type: 'choice', value: 'V0' },
        ],
      }),
    );
    const options = {
      state: goal,
      media: prepared,
      capture: capture(),
      originalSha256: sha('original'),
      cancelGeneration: 0,
      policyIdentity: 'actual-fixture-policy',
      assertCurrent: async () => prepared.assertCurrent(),
      executeDecision: execute,
    };
    expect(await classifyNativeEnhancedInputMedia(options)).toMatchObject({
      effective: true,
      pending: false,
      references: [{ cache: 'miss' }, { cache: 'miss' }],
    });
    expect(execute.mock.calls[0]![0].input).toEqual([prepared.images[0]!.input]);
    expect(goal.originalMediaRatings).toHaveLength(2);
    expect(goal.originalMediaRatings![0]).not.toHaveProperty('source');
    expect(await classifyNativeEnhancedInputMedia(options)).toMatchObject({
      references: [{ cache: 'hit' }, { cache: 'hit' }],
    });
    expect(execute).toHaveBeenCalledTimes(2);
    await classifyNativeEnhancedInputMedia({ ...options, cancelGeneration: 1 });
    expect(execute).toHaveBeenCalledTimes(4);
  });
  it('keeps an unqualified image classifier pending without making a paid request', async () => {
    const execute = vi.fn();
    const answer = await classifyNativeEnhancedInputMedia({
      state: state(),
      media: media(),
      capture: capture(),
      originalSha256: sha('original'),
      cancelGeneration: 0,
      assertCurrent: async () => {},
      executeDecision: execute,
    });
    expect(answer).toEqual({ effective: false, pending: true, references: [] });
    expect(execute).not.toHaveBeenCalled();
  });
  it('lets the original file tool read real admitted material while hiding original inputs and failed drafts', async () => {
    mkdirSync(path.join(root, 'chapters'), { recursive: true });
    mkdirSync(path.join(root, '.closure'), { recursive: true });
    writeFileSync(path.join(root, 'chapters', 'ch1.md'), 'real admitted material');
    writeFileSync(
      path.join(root, '.closure', 'original-native-input.json'),
      'PRIVATE ORIGINAL GOAL',
    );
    writeFileSync(path.join(root, 'failed.md'), 'PRIVATE FAILED CANDIDATE');
    const readContext = nativeReadContextSchema.parse({
      version: 1,
      projectPath: root,
      sessionId: 's',
      workId: 'work',
      originalRequestId: 'original',
      target: { episodeId: 'ep' },
      presentationOrder: { orderedEpisodeIds: ['ep'], witnessSha256: 'a'.repeat(64) },
      h: { kind: 'whole-book-author-plan' },
      t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
      pov: { kind: 'author' },
      provenance: { source: 'manual-chapter', manualActionId: 'author-action' },
      contextSha256: 'a'.repeat(64),
    });
    const read = (filePath: string) =>
      readFileHandler({
        params: { filePath },
        projectDir: root,
        sessionId: 's',
        abort: new AbortController().signal,
        readContext,
      });
    expect((await read('failed.md')).output).toContain('PRIVATE FAILED CANDIDATE');
    await withNativeEnhancedSolverVisibility(
      {
        projectPath: root,
        materials: [
          {
            source: {
              work: { namespace: 'project', workId: 'work', registryId: '10000' },
              domain: 'chapter-file',
              sourceId: 'ch1',
              clock: 'chapter-file-sha',
              revision: sha('real admitted material'),
              contentHash: sha('real admitted material'),
            },
            text: 'real admitted material',
          },
        ],
        assertCurrent: async () => {},
      },
      async () => {
        expect((await read('chapters/ch1.md')).output).toContain('real admitted material');
        expect((await read('.closure/original-native-input.json')).output).not.toContain(
          'PRIVATE ORIGINAL GOAL',
        );
        expect((await read('failed.md')).output).not.toContain('PRIVATE FAILED CANDIDATE');
        expect(() => assertNativeEnhancedHistoryVisible()).toThrow('private-history');
      },
    );
    expect((await read('failed.md')).output).toContain('PRIVATE FAILED CANDIDATE');
  });
});
