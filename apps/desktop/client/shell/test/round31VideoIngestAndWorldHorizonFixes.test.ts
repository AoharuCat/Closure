import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectDocumentSchema, type CharacterAssetCard } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { rmBestEffort } from './rmBestEffort';

const fixture = vi.hoisted(() => ({
  home: '',
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => fixture.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: { getPath: () => fixture.home || tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  shell: {},
}));

import { closeDb, getDb } from '../main/db/index';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { commitSimTick } from '../main/db/worldSimV2Repository';
import { insertWorldSlice } from '../main/db/worldStateRepository';
import * as projectWatcher from '../main/fs/projectWatcher';
import { allowPath, revokePath } from '../main/core/pathGuard';
import {
  _resetWorldSimV2WiringStateForTest,
  buildChapterSubtextPacket,
  createShellWorldClockEnginePorts,
  parseEpisodeOrdinalFallback,
  readWorldSimSnapshotForAgent,
  resolveWorldSimEpisodeHorizon,
} from '../main/ipc/worldSimV2Ipc';
import { assertPublicHttpUrl } from '../main/research/netGuard';
import {
  ALLOWED_PUBLIC_VIDEO_EXTENSIONS,
  _setPublicVideoIngestDepsForTest,
  assertGuardedYtDlpSubresourceUrls,
  extractYtDlpSubresourceUrls,
  fetchPublicVideoEvidence,
} from '../main/research/media/publicVideoIngest';

function makeProtocolGuard(): typeof assertPublicHttpUrl {
  return (rawUrl, allowlist = [], resolveHost, signal) =>
    assertPublicHttpUrl(rawUrl, allowlist, resolveHost, signal);
}

describe('Round 31 — Macro P1-2: publicVideoIngest sub-resource protocol preflight, media ext allowlist & registerSelfWrite', () => {
  const tempDirs: string[] = [];
  const allowed: string[] = [];

  function makeProjectDir(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    mkdirSync(path.join(dir, 'materials'), { recursive: true });
    tempDirs.push(dir);
    allowPath(dir);
    allowed.push(dir);
    return dir;
  }

  beforeEach(() => {
    _setPublicVideoIngestDepsForTest(null);
  });

  afterEach(() => {
    _setPublicVideoIngestDepsForTest(null);
    vi.restoreAllMocks();
    while (allowed.length > 0) revokePath(allowed.pop()!);
    for (const d of tempDirs.splice(0)) rmBestEffort(d);
  });

  it('extracts nested sub-resource URLs recursively and blocks non-http(s) protocols before any download runs', async () => {
    const projectDir = makeProjectDir('r31-video-ssrf-');
    const fakeYtDlp = path.join(projectDir, 'yt-dlp.exe');
    writeFileSync(fakeYtDlp, 'MZ');

    const maliciousPayloads: Array<{
      name: string;
      metadata: Record<string, unknown>;
      expectedPattern: RegExp;
    }> = [
      {
        name: 'subtitles -> file:// local protocol',
        metadata: {
          title: 'File Proto Sub',
          url: 'https://cdn.example.com/v.mp4',
          subtitles: {
            zh: [{ ext: 'srt', url: 'file:///C:/Windows/win.ini' }],
          },
        },
        expectedPattern: /拒绝视频子资源协议|file:/i,
      },
      {
        name: 'manifest_url -> ftp:// protocol',
        metadata: {
          title: 'FTP Manifest',
          manifest_url: 'ftp://files.example.com/playlist.m3u8',
        },
        expectedPattern: /拒绝视频子资源协议|ftp:/i,
      },
      {
        name: 'hls_aes.uri -> javascript: protocol',
        metadata: {
          title: 'HLS Key JS',
          url: 'https://cdn.example.com/v.m3u8',
          hls_aes: { uri: 'javascript:alert(1)' },
        },
        expectedPattern: /拒绝视频子资源协议|javascript:/i,
      },
      {
        name: 'formats[].fragments[].url -> data: protocol',
        metadata: {
          title: 'Fragment Data Proto',
          formats: [
            {
              url: 'https://cdn.example.com/master.m3u8',
              fragments: [{ url: 'data:text/plain;base64,SGVsbG8=' }],
            },
          ],
        },
        expectedPattern: /拒绝视频子资源协议|data:/i,
      },
    ];

    for (const tc of maliciousPayloads) {
      const seenCalls: string[][] = [];
      await expect(
        fetchPublicVideoEvidence(
          { projectPath: projectDir, url: 'https://video.example.com/watch?v=ssrf', mode: 'video' },
          {
            ytDlpPath: fakeYtDlp,
            guard: makeProtocolGuard(),
            runYtDlpFn: async (_exe, args) => {
              seenCalls.push(args);
              if (args.includes('--dump-single-json')) {
                return { exitCode: 0, stdout: JSON.stringify(tc.metadata), stderr: '' };
              }
              throw new Error(`download step must NEVER execute for ${tc.name}`);
            },
          },
        ),
        tc.name,
      ).rejects.toThrow(tc.expectedPattern);

      // Only the metadata preflight (--dump-single-json) ran; zero download calls executed.
      expect(seenCalls, tc.name).toHaveLength(1);
      expect(seenCalls[0]).toContain('--dump-single-json');
      expect(seenCalls[0]).toContain('--no-playlist');
      expect(seenCalls[0]).toContain('--ignore-config');
      expect(seenCalls[0]).toContain('--no-allow-dynamic-mpd');
    }

    // Fail-closed when metadata probe returns malformed JSON or empty stdout (without legacy subtitle stub)
    await expect(
      fetchPublicVideoEvidence(
        {
          projectPath: projectDir,
          url: 'https://video.example.com/watch?v=badjson',
          mode: 'video',
        },
        {
          ytDlpPath: fakeYtDlp,
          guard: makeProtocolGuard(),
          runYtDlpFn: async () => ({ exitCode: 0, stdout: '{not-valid-json', stderr: '' }),
        },
      ),
    ).rejects.toThrow(/JSON 解析失败/);

    await expect(
      fetchPublicVideoEvidence(
        { projectPath: projectDir, url: 'https://video.example.com/watch?v=empty', mode: 'video' },
        {
          ytDlpPath: fakeYtDlp,
          guard: makeProtocolGuard(),
          runYtDlpFn: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        },
      ),
    ).rejects.toThrow(/元数据为空/);

    // Direct helper check for recursive extraction
    const extracted = extractYtDlpSubresourceUrls({
      url: 'https://cdn.example.com/a.mp4',
      manifest_url: 'https://cdn.example.com/m.m3u8',
      entries: [
        {
          formats: [
            {
              url: 'https://cdn.example.com/f1.mp4',
              fragment_base_url: 'https://cdn.example.com/seg/',
            },
          ],
          automatic_captions: { en: [{ url: 'https://cdn.example.com/en.vtt' }] },
        },
      ],
    });
    expect(extracted).toEqual(
      expect.arrayContaining([
        'https://cdn.example.com/a.mp4',
        'https://cdn.example.com/m.m3u8',
        'https://cdn.example.com/f1.mp4',
        'https://cdn.example.com/seg/',
        'https://cdn.example.com/en.vtt',
      ]),
    );
    await expect(
      assertGuardedYtDlpSubresourceUrls(extracted, makeProtocolGuard()),
    ).resolves.toBeUndefined();
  });

  it('rejects dangerous executable and non-allowlisted extensions (.exe/.bat/.ps1/.html/.js/.svg), allows safe media containers, and invokes registerSelfWrite before writing to materials/', async () => {
    const projectDir = makeProjectDir('r31-video-ext-');
    const fakeYtDlp = path.join(projectDir, 'yt-dlp.exe');
    writeFileSync(fakeYtDlp, 'MZ');

    const safeMetaJson = JSON.stringify({
      title: 'Public Reference Clip',
      url: 'https://cdn.example.com/public-clip.mp4',
      formats: [
        { format_id: 'mp4', protocol: 'https', url: 'https://cdn.example.com/public-clip.mp4' },
      ],
    });

    for (const badExt of ['.exe', '.bat', '.ps1', '.js', '.html', '.svg']) {
      expect(ALLOWED_PUBLIC_VIDEO_EXTENSIONS.has(badExt)).toBe(false);
      await expect(
        fetchPublicVideoEvidence(
          {
            projectPath: projectDir,
            url: `https://video.example.com/watch?bad=${badExt}`,
            mode: 'video',
          },
          {
            ytDlpPath: fakeYtDlp,
            guard: makeProtocolGuard(),
            runYtDlpFn: async (_exe, args, opts) => {
              if (args.includes('--dump-single-json')) {
                return { exitCode: 0, stdout: safeMetaJson, stderr: '' };
              }
              writeFileSync(path.join(opts.cwd, `video${badExt}`), 'MALICIOUS-PAYLOAD');
              return { exitCode: 0, stdout: '', stderr: '' };
            },
          },
        ),
        `extension ${badExt}`,
      ).rejects.toThrow(/dangerous executable file extension|非白名单媒体文件扩展名/i);
    }

    // Nothing dangerous ever landed in materials/
    const matEntriesAfterReject = readdirSync(path.join(projectDir, 'materials')).filter(
      (f) => f !== '.derived',
    );
    expect(matEntriesAfterReject).toEqual([]);

    // Valid allowlisted .mp4 succeeds, enforces [protocol=https]/[protocol=http] in -f, and calls real registerSelfWrite(destAbs)
    const selfWriteSpy = vi.spyOn(projectWatcher, 'registerSelfWrite');
    const capturedDownloadArgs: string[][] = [];
    const okRes = await fetchPublicVideoEvidence(
      { projectPath: projectDir, url: 'https://video.example.com/watch?v=safe', mode: 'video' },
      {
        ytDlpPath: fakeYtDlp,
        guard: makeProtocolGuard(),
        runYtDlpFn: async (_exe, args, opts) => {
          if (args.includes('--dump-single-json')) {
            return { exitCode: 0, stdout: safeMetaJson, stderr: '' };
          }
          capturedDownloadArgs.push(args);
          writeFileSync(path.join(opts.cwd, 'video.mp4'), Buffer.from('FAKE-SAFE-MP4-BYTES'));
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    );

    expect(okRes.outcome).toBe('video');
    expect(okRes.savedRelativePath).toMatch(/^materials\/Public Reference Clip-[0-9a-f]{8}\.mp4$/);
    const destAbs = path.join(projectDir, okRes.savedRelativePath!);
    expect(existsSync(destAbs)).toBe(true);
    expect(selfWriteSpy).toHaveBeenCalledWith(destAbs);

    expect(capturedDownloadArgs).toHaveLength(1);
    const fIdx = capturedDownloadArgs[0]!.indexOf('-f');
    expect(fIdx).toBeGreaterThan(-1);
    const fExpr = capturedDownloadArgs[0]![fIdx + 1]!;
    expect(fExpr).toContain('[protocol=https]');
    expect(fExpr).toContain('[protocol=http]');
    expect(capturedDownloadArgs[0]).toContain('--downloader-args');
    expect(capturedDownloadArgs[0]).toContain(
      'ffmpeg:-protocol_whitelist http,https,tcp,tls,crypto',
    );
  });

  it('rejects non-regular subtitle artifacts (symlink/junction and directory) via lstatSync before writing to materials/', async () => {
    const projectDir = makeProjectDir('r31-sub-lstat-');
    const fakeYtDlp = path.join(projectDir, 'yt-dlp.exe');
    writeFileSync(fakeYtDlp, 'MZ');

    const safeSubMetaJson = JSON.stringify({
      title: 'Subtitle Lstat Clip',
      url: 'https://cdn.example.com/public-clip.mp4',
      subtitles: { zh: [{ ext: 'srt', url: 'https://cdn.example.com/sub.zh.srt' }] },
    });

    const selfWriteSpy = vi.spyOn(projectWatcher, 'registerSelfWrite');

    // 1. Directory masquerading as evidence.zh.srt (!isFile())
    await expect(
      fetchPublicVideoEvidence(
        {
          projectPath: projectDir,
          url: 'https://video.example.com/watch?sub=dir',
          mode: 'subtitles',
        },
        {
          ytDlpPath: fakeYtDlp,
          guard: makeProtocolGuard(),
          runYtDlpFn: async (_exe, args, opts) => {
            if (args.includes('--dump-single-json')) {
              return { exitCode: 0, stdout: safeSubMetaJson, stderr: '' };
            }
            mkdirSync(path.join(opts.cwd, 'evidence.zh.srt'), { recursive: true });
            return { exitCode: 0, stdout: '', stderr: '' };
          },
        },
      ),
    ).rejects.toThrow(/非普通文件的字幕产物/);

    // 2. Symlink/junction masquerading as evidence.zh.srt (isSymbolicLink())
    const outsideTargetDir = makeProjectDir('r31-sub-target-');
    const outsideSecretFile = path.join(outsideTargetDir, 'secret.txt');
    writeFileSync(outsideSecretFile, 'TOP-SECRET-OUTSIDE', 'utf8');

    await expect(
      fetchPublicVideoEvidence(
        {
          projectPath: projectDir,
          url: 'https://video.example.com/watch?sub=link',
          mode: 'subtitles',
        },
        {
          ytDlpPath: fakeYtDlp,
          guard: makeProtocolGuard(),
          runYtDlpFn: async (_exe, args, opts) => {
            if (args.includes('--dump-single-json')) {
              return { exitCode: 0, stdout: safeSubMetaJson, stderr: '' };
            }
            const linkPath = path.join(opts.cwd, 'evidence.zh.srt');
            try {
              symlinkSync(outsideSecretFile, linkPath, 'file');
            } catch {
              symlinkSync(
                outsideTargetDir,
                linkPath,
                process.platform === 'win32' ? 'junction' : 'dir',
              );
            }
            return { exitCode: 0, stdout: '', stderr: '' };
          },
        },
      ),
    ).rejects.toThrow(/非普通文件的字幕产物/);

    expect(selfWriteSpy).not.toHaveBeenCalled();
    expect(readdirSync(path.join(projectDir, 'materials')).filter((f) => f !== '.derived')).toEqual(
      [],
    );
  });
});

describe('Round 31 — Micro P2-2: worldSimV2Ipc resolveWorldSimEpisodeHorizon 1-based fallback parity', () => {
  let tempRoot = '';

  function createProject(
    folderName: string,
    docOverrides?: Record<string, unknown>,
  ): { projectDir: string; projectId: string } {
    const dir = path.join(tempRoot, folderName);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    allowPath(dir);
    const base = createEmptyProjectDocument(folderName, 'novel');
    const doc = projectDocumentSchema.parse({
      ...base,
      ...docOverrides,
    });
    saveProject(dir, doc);
    ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(dir),
      path: path.resolve(dir),
    });
    const proj = getProject(path.resolve(dir))!;
    return { projectDir: dir, projectId: proj.projectId };
  }

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'closure-r31-horizon-'));
    fixture.home = tempRoot;
    _resetWorldSimV2WiringStateForTest();
    mkdirSync(path.join(tempRoot, '.closure', 'data'), { recursive: true });
    getDb();
  });

  afterEach(() => {
    _resetWorldSimV2WiringStateForTest();
    closeDb();
    revokePath(tempRoot);
    rmBestEffort(tempRoot);
  });

  afterAll(() => {
    fixture.home = '';
  });

  it('unifies fallback horizon comparison to 1-based ordinals so boundary chapter aliases (ch-1 / 第1章) are retained on ep-1 while future aliases (ch-2 / 第2章) are clipped', () => {
    expect(parseEpisodeOrdinalFallback('ep-1')).toBe(1);
    expect(parseEpisodeOrdinalFallback('ch-1')).toBe(1);
    expect(parseEpisodeOrdinalFallback('ch01')).toBe(1);
    expect(parseEpisodeOrdinalFallback('第1章')).toBe(1);
    expect(parseEpisodeOrdinalFallback('第2章')).toBe(2);

    const doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('horizon-unit', 'novel'),
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '第一章' },
        { id: 'ep-2', index: 1, title: '第二章' },
        { id: 'ep-3', index: 2, title: '第三章' },
      ],
    });

    const horizonEp1 = resolveWorldSimEpisodeHorizon(doc, [], [], 'ep-1');
    expect(horizonEp1.targetEpisodeOrder).toBe(0);
    // Exact known ID comparisons (0-based)
    expect(horizonEp1.isEpisodeWithinHorizon('ep-1')).toBe(true);
    expect(horizonEp1.isEpisodeWithinHorizon('ep-2')).toBe(false);
    expect(horizonEp1.isEpisodeWithinHorizon('ep-3')).toBe(false);
    // Boundary aliases (1-based: 1 <= 1 -> true, previously broken as 1 <= 0 -> false!)
    expect(horizonEp1.isEpisodeWithinHorizon('ch-1')).toBe(true);
    expect(horizonEp1.isEpisodeWithinHorizon('ch01')).toBe(true);
    expect(horizonEp1.isEpisodeWithinHorizon('第1章')).toBe(true);
    // Future aliases (1-based: 2 <= 1 -> false)
    expect(horizonEp1.isEpisodeWithinHorizon('ch-2')).toBe(false);
    expect(horizonEp1.isEpisodeWithinHorizon('第2章')).toBe(false);
    expect(horizonEp1.isEpisodeWithinHorizon('ch-3')).toBe(false);
    // Unparseable unknown episode remains Fail-Closed
    expect(horizonEp1.isEpisodeWithinHorizon('bonus-secret')).toBe(false);

    // Non-numeric outline IDs fall back via targetKnownOrder + 1 (1-based)
    const nonNumericDoc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('horizon-non-numeric', 'novel'),
      episode_outlines: [
        { id: 'arc-opening', index: 0, title: '开篇' },
        { id: 'arc-rising', index: 1, title: '承接' },
      ],
    });
    const horizonOpening = resolveWorldSimEpisodeHorizon(nonNumericDoc, [], [], 'arc-opening');
    expect(horizonOpening.isEpisodeWithinHorizon('arc-opening')).toBe(true);
    expect(horizonOpening.isEpisodeWithinHorizon('arc-rising')).toBe(false);
    expect(horizonOpening.isEpisodeWithinHorizon('ch-1')).toBe(true);
    expect(horizonOpening.isEpisodeWithinHorizon('第1章')).toBe(true);
    expect(horizonOpening.isEpisodeWithinHorizon('ch-2')).toBe(false);
    expect(horizonOpening.isEpisodeWithinHorizon('第2章')).toBe(false);

    // Reverse direction: unknown alias target ('第1章') vs known non-numeric candidates
    const horizonCn1 = resolveWorldSimEpisodeHorizon(nonNumericDoc, [], [], '第1章');
    expect(horizonCn1.isEpisodeWithinHorizon('arc-opening')).toBe(true);
    expect(horizonCn1.isEpisodeWithinHorizon('arc-rising')).toBe(false);
  });

  it('end-to-end: retains ch-1 / 第1章 world slices & ticks while clipping ch-2 / 第2章 in loadState, buildChapterSubtextPacket, and readWorldSimSnapshotForAgent when targeting ep-1', () => {
    const actor: CharacterAssetCard = {
      id: 'char-s1',
      type: 'character',
      name: '顾沉',
      characterTier: 'S',
      basics: { occupation: '侦探' },
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
      npcAutonomy: {
        independentAgenda: '暗查旧港走私账本',
        localSuperiority: '掌握海关密档',
      },
    };
    const { projectDir, projectId } = createProject('proj-alias-horizon', {
      asset_cards: [actor],
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '第一章' },
        { id: 'ep-2', index: 1, title: '第二章' },
      ],
      novel: {
        chapters: [
          {
            id: 'ch-1',
            title: '第一章',
            sort_order: 0,
            sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
          },
          {
            id: 'ch-2',
            title: '第二章',
            sort_order: 1,
            sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch-2.md' }],
          },
        ],
      },
      world_sim_v2: { enabled: true, autonomyMode: 'undercurrent_auto' },
    });

    // Slice 1 uses alias 'ch-1' and Slice 1b uses alias '第1章'; Slice 2 uses future alias 'ch-2'
    insertWorldSlice(
      projectId,
      { id: 'ch-1:10', episodeId: 'ch-1', storyTime: 10, title: '第一章别名切片' },
      [
        {
          subjectId: 'char-s1',
          axis: 'cognitive',
          path: '/misunderstands/dock_guard',
          op: 'replace',
          value: '第一章误以为码头守卫可信',
        },
      ],
      [{ id: 'char-s1', type: 'character', name: '顾沉', firstSeenStoryTime: 10 }],
      'derived',
    );
    insertWorldSlice(
      projectId,
      { id: 'cn-1:12', episodeId: '第1章', storyTime: 12, title: '中文第一章切片' },
      [
        {
          subjectId: 'char-s1',
          axis: 'physical',
          path: '/location',
          op: 'replace',
          value: '旧港灯塔',
        },
      ],
      [],
      'derived',
    );
    insertWorldSlice(
      projectId,
      { id: 'ch-2:20', episodeId: 'ch-2', storyTime: 20, title: '第二章未来切片' },
      [
        {
          subjectId: 'char-s1',
          axis: 'cognitive',
          path: '/misunderstands/future_betrayal',
          op: 'replace',
          value: '第二章才曝光的未来背叛',
        },
      ],
      [],
      'derived',
    );

    commitSimTick({
      projectId,
      tickId: 'tick-ch1',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: '第1章',
      storyTimeDeltaDays: 1,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: false },
      ripples: [
        {
          rippleId: 'rip-ch1-arrived',
          projectId,
          simTickId: 'tick-ch1',
          targetNodeId: 'loc-harbor',
          originEventSummary: '第一章港口封锁令',
          channelKind: 'express_courier',
          departStoryTimeDays: 0,
          etaStoryTimeDays: 1,
          estimatedArrivalEpisodeId: 'ch-1',
          targetActorIds: ['char-s1'],
          expectedConsequenceKind: 'price_spike',
          status: 'arrived',
          createdAt: '2026-11-27T10:00:00.000Z',
        },
      ],
      edges: [
        {
          simEdgeId: 'edge-ch1',
          projectId,
          simTickId: 'tick-ch1',
          track: 'history',
          fromActorId: 'char-s1',
          toActorId: 'char-ally',
          relationType: 'ally',
          summary: '第一章暗线合作',
          asOfEpisodeId: 'ch-1',
          status: 'active',
          createdAt: '2026-11-27T10:00:00.000Z',
        },
      ],
    });
    commitSimTick({
      projectId,
      tickId: 'tick-ch2',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ch-2',
      storyTimeDeltaDays: 2,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: false },
      ripples: [
        {
          rippleId: 'rip-ch2-future',
          projectId,
          simTickId: 'tick-ch2',
          targetNodeId: 'loc-harbor',
          originEventSummary: '第二章未来危机',
          channelKind: 'express_courier',
          departStoryTimeDays: 2,
          etaStoryTimeDays: 3,
          estimatedArrivalEpisodeId: '第2章',
          targetActorIds: ['char-s1'],
          expectedConsequenceKind: 'power_vacuum',
          status: 'arrived',
          createdAt: '2026-11-27T10:10:00.000Z',
        },
      ],
      edges: [
        {
          simEdgeId: 'edge-ch2-future',
          projectId,
          simTickId: 'tick-ch2',
          track: 'history',
          fromActorId: 'char-s1',
          toActorId: 'char-ally',
          relationType: 'betrayal',
          summary: '第二章未来决裂',
          asOfEpisodeId: 'ch-2',
          status: 'active',
          createdAt: '2026-11-27T10:10:00.000Z',
        },
      ],
    });

    // 1. loadState(projectId, 'ep-1') retains ch-1 & 第1章 slices/ripples, excludes ch-2 / 第2章
    const ports = createShellWorldClockEnginePorts(projectDir);
    const state = ports.loadState(projectId, 'ep-1') as Awaited<ReturnType<typeof ports.loadState>>;
    expect(state.currentStoryTime).toBe(12);
    expect(state.currentStoryTimeDays).toBe(1);
    expect(state.worldPatches?.some((p) => p.path === '/misunderstands/dock_guard')).toBe(true);
    expect(state.worldPatches?.some((p) => p.path === '/location' && p.value === '旧港灯塔')).toBe(
      true,
    );
    expect(state.worldPatches?.some((p) => p.path === '/misunderstands/future_betrayal')).toBe(
      false,
    );
    expect(state.ripples.map((r) => r.rippleId)).toEqual(['rip-ch1-arrived']);

    // 2. buildChapterSubtextPacket('ep-1') retains chapter-1 blind spots & collisions, excludes chapter-2
    const packet = buildChapterSubtextPacket(projectId, projectDir, {
      episodeId: 'ep-1',
      onStageCharacterIds: ['char-s1'],
      locationIds: ['loc-harbor'],
    });
    expect((packet.undercurrentCollisions ?? []).map((c) => c.itemId)).toEqual(['rip-ch1-arrived']);
    const blindSpots = (packet.sceneAgendaSubtexts?.[0]?.cognitiveBlindSpots ?? []).join('\n');
    expect(blindSpots).toContain('第一章误以为码头守卫可信');
    expect(blindSpots).not.toContain('第二章才曝光的未来背叛');

    // 3. readWorldSimSnapshotForAgent('ep-1') retains ch-1 edge & ripple, clips ch-2
    const snap = readWorldSimSnapshotForAgent(projectDir, { episodeId: 'ep-1' });
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.ripples.map((r) => r.rippleId)).toEqual(['rip-ch1-arrived']);
      expect(snap.edges.map((e) => e.simEdgeId)).toEqual(['edge-ch1']);
    }
  });
});
