import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { registerProjectDocumentSyncReaders } from '../src/core/projectDocumentReaderPort';
import {
  buildProjectChapterTrackMap,
  invalidateChapterTrackCache,
  readWritingRulesBookProfile,
  resolveProjectEffectiveRatingTrack,
} from '../src/core/ratingTrackPolicy';
import {
  getChapterTrackCacheStats,
  resetChapterTrackCacheStats,
} from '../src/core/chapterTrackCache';

const tempDirs: string[] = [];

function ageTree(
  rootDir: string,
  files: readonly string[],
  dirs: readonly string[] = [],
  secAgo = 5,
): void {
  const past = new Date(Date.now() - secAgo * 1000);
  for (const f of files) utimesSync(f, past, past);
  for (const d of dirs) utimesSync(d, past, past);
  utimesSync(rootDir, past, past);
}

function makeTempProject(): {
  root: string;
  chaptersDir: string;
  settingsDir: string;
  projectYaml: string;
} {
  const root = mkdtempSync(path.join(tmpdir(), 'shell-core-track-cache-'));
  tempDirs.push(root);
  const chaptersDir = path.join(root, 'chapters');
  const settingsDir = path.join(root, 'settings');
  mkdirSync(chaptersDir, { recursive: true });
  mkdirSync(settingsDir, { recursive: true });
  const projectYaml = path.join(root, 'project.yaml');
  writeFileSync(
    projectYaml,
    [
      'meta:',
      '  id: work-cache-test',
      'novel:',
      '  chapters:',
      '    - id: ch-1',
      '      sort_order: 0',
      '      sections:',
      '        - content_file: chapters/ch-1.md',
      '    - id: ch-2',
      '      sort_order: 1',
      '      sections:',
      '        - content_file: chapters/ch-2.md',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    path.join(chaptersDir, 'ch-1.md'),
    '---\ntitle: Chapter 1\n---\nHello world\n',
    'utf8',
  );
  writeFileSync(
    path.join(chaptersDir, 'ch-2.md'),
    '---\ntitle: Chapter 2\n---\nCalm scene\n',
    'utf8',
  );
  writeFileSync(
    path.join(settingsDir, 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }),
    'utf8',
  );
  return { root, chaptersDir, settingsDir, projectYaml };
}

beforeAll(() => {
  registerProjectDocumentSyncReaders({
    readRecordSync: (projectDir) => {
      const p = path.join(projectDir, 'project.yaml');
      if (!existsSync(p)) return null;
      const root = yaml.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
      const outlinePath = path.join(projectDir, 'canon', 'outline.yaml');
      if (existsSync(outlinePath)) {
        const shard = yaml.parse(readFileSync(outlinePath, 'utf8')) as Record<string, unknown>;
        return { ...root, ...shard };
      }
      return root;
    },
    readSnapshotSync: () => null,
  });
});

afterEach(() => {
  invalidateChapterTrackCache();
  resetChapterTrackCacheStats();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('chapterTrackCache & resolveProjectEffectiveRatingTrack', () => {
  it('skips buildProjectChapterTrackMap when no chapter/episode target is requested and uses O(1) lookup for a single chapter', () => {
    const { root, chaptersDir, settingsDir, projectYaml } = makeTempProject();
    writeFileSync(
      path.join(chaptersDir, 'ch-2.md'),
      '---\ndistribution_mode: internal_unlocked\n---\nAdult branch\n',
      'utf8',
    );
    ageTree(
      root,
      [
        projectYaml,
        path.join(chaptersDir, 'ch-1.md'),
        path.join(chaptersDir, 'ch-2.md'),
        path.join(settingsDir, 'writing-rules.json'),
      ],
      [chaptersDir, settingsDir],
    );
    resetChapterTrackCacheStats();

    // 1. Book-level resolution (no targetChapterId / targetEpisodeId) MUST NOT scan chapterMap.
    const bookDecision = resolveProjectEffectiveRatingTrack(root);
    expect(bookDecision.allowAdult).toBe(false);
    expect(getChapterTrackCacheStats().chapterMap).toEqual({ hits: 0, misses: 0 });

    // Second call hits writingRules cache with 0 chapterMap scans.
    const bookDecision2 = resolveProjectEffectiveRatingTrack(root);
    expect(bookDecision2.allowAdult).toBe(false);
    expect(getChapterTrackCacheStats().chapterMap).toEqual({ hits: 0, misses: 0 });
    expect(getChapterTrackCacheStats().writingRules.hits).toBeGreaterThanOrEqual(1);

    // 2. Single-chapter target resolves directly in O(1) without full directory scan
    //    (including `.md` suffixed chapter IDs matching normalized override keys).
    writeFileSync(
      path.join(settingsDir, 'chapter-rule-overrides.json'),
      JSON.stringify({
        overrides: { 'ch-override-only': { distributionMode: 'internal_unlocked' } },
      }),
      'utf8',
    );
    const ch1 = resolveProjectEffectiveRatingTrack(root, { targetChapterId: 'ch-1' });
    const ch2 = resolveProjectEffectiveRatingTrack(root, { targetChapterId: 'ch-2' });
    const chOv = resolveProjectEffectiveRatingTrack(root, {
      targetChapterId: 'ch-override-only.md',
    });
    expect(ch1.allowAdult).toBe(false);
    expect(ch2.allowAdult).toBe(true);
    expect(chOv.allowAdult).toBe(true);
    expect(getChapterTrackCacheStats().chapterMap).toEqual({ hits: 0, misses: 0 });
  });

  it('guards 100ms racy writes Fail-Closed, caches steady-state maps, and invalidates on file/dir/override/shard/symlink edits', () => {
    const { root, chaptersDir, settingsDir, projectYaml } = makeTempProject();
    const ch1Path = path.join(chaptersDir, 'ch-1.md');
    const ch2Path = path.join(chaptersDir, 'ch-2.md');
    const rulesPath = path.join(settingsDir, 'writing-rules.json');

    // 1. Inside 100ms racy-write window: cache is NOT populated; same-length overwrite is immediately visible.
    resetChapterTrackCacheStats();
    const hot1 = buildProjectChapterTrackMap(root);
    expect(hot1.get('ch-1')?.explicitAdult).toBe(false);
    writeFileSync(ch1Path, '---\nrating_scope: adult_only\n---\n', 'utf8');
    const hot2 = buildProjectChapterTrackMap(root);
    expect(hot2.get('ch-1')?.ratingScope).toBe('adult_only');
    expect(getChapterTrackCacheStats().chapterMap.hits).toBe(0);

    // 2. Outside 100ms window: steady-state calls hit cache and return independent copies.
    writeFileSync(ch1Path, '---\ntitle: Chapter 1\n---\nClean\n', 'utf8');
    ageTree(root, [projectYaml, ch1Path, ch2Path, rulesPath], [chaptersDir, settingsDir]);
    resetChapterTrackCacheStats();

    const m1 = buildProjectChapterTrackMap(root);
    expect(m1.get('ch-1')?.ratingScope).toBe('general');
    expect(getChapterTrackCacheStats().chapterMap).toEqual({ hits: 0, misses: 1 });
    m1.delete('ch-1'); // mutating returned Map must not poison cache

    const m2 = buildProjectChapterTrackMap(root);
    expect(m2.get('ch-1')?.ratingScope).toBe('general');
    expect(getChapterTrackCacheStats().chapterMap).toEqual({ hits: 1, misses: 1 });

    // 3. In-place frontmatter edit invalidates chapterMap immediately.
    writeFileSync(ch1Path, '---\nrating_scope: adult_only\n---\nUpdated\n', 'utf8');
    ageTree(root, [ch1Path], [], 3);
    const m3 = buildProjectChapterTrackMap(root);
    expect(m3.get('ch-1')?.ratingScope).toBe('adult_only');
    expect(getChapterTrackCacheStats().chapterMap.misses).toBe(2);

    // 4. Adding a new chapter file invalidates via chapters dir mtime.
    const ch3Path = path.join(chaptersDir, 'ch-3.md');
    writeFileSync(ch3Path, '---\nexplicit_adult: true\n---\nNew adult\n', 'utf8');
    ageTree(root, [ch3Path], [chaptersDir], 2);
    const m4 = buildProjectChapterTrackMap(root);
    expect(m4.get('ch-3')?.explicitAdult).toBe(true);

    // 5. Chapter override JSON creation invalidates chapterMap & overrides cache.
    const overridesPath = path.join(settingsDir, 'chapter-rule-overrides.json');
    writeFileSync(
      overridesPath,
      JSON.stringify({ overrides: { 'ch-2': { distributionMode: 'internal_unlocked' } } }),
      'utf8',
    );
    ageTree(root, [overridesPath], [settingsDir], 2);
    const m5 = buildProjectChapterTrackMap(root);
    expect(m5.get('ch-2')?.distributionMode).toBe('internal_unlocked');
    expect(m5.get('ch-2')?.ratingScope).toBe('adult_only');

    // 6. Writing-rules change invalidates book profile cache.
    expect(readWritingRulesBookProfile(root)).toBe('dual_track_hybrid');
    writeFileSync(
      rulesPath,
      JSON.stringify({ bookDistributionProfile: 'public_serialized' }),
      'utf8',
    );
    ageTree(root, [rulesPath], [], 2);
    expect(readWritingRulesBookProfile(root)).toBe('public_serialized');

    // 7. Canon outline shard creation/edit invalidates chapterMap on v2 sharded layouts.
    const canonDir = path.join(root, 'canon');
    mkdirSync(canonDir, { recursive: true });
    const outlineShard = path.join(canonDir, 'outline.yaml');
    writeFileSync(outlineShard, 'novel:\n  chapters: []\n', 'utf8');
    ageTree(root, [outlineShard], [canonDir], 2);
    const missesBeforeShard = getChapterTrackCacheStats().chapterMap.misses;
    buildProjectChapterTrackMap(root);
    expect(getChapterTrackCacheStats().chapterMap.misses).toBe(missesBeforeShard + 1);

    // 8. Symlinked chapter fails closed (never serves stale cached entry).
    const outside = path.join(root, 'outside-link.md');
    writeFileSync(outside, '---\nrating_scope: adult_only\n---\n', 'utf8');
    const symChapter = path.join(chaptersDir, 'ch-sym.md');
    try {
      symlinkSync(outside, symChapter, 'file');
      ageTree(root, [outside], [chaptersDir], 2);
      const hitsBefore = getChapterTrackCacheStats().chapterMap.hits;
      buildProjectChapterTrackMap(root);
      expect(getChapterTrackCacheStats().chapterMap.hits).toBe(hitsBefore);
    } catch {
      // Symlink creation may require elevated privilege on some Windows hosts.
    }
  });

  it('decouples per-chapter frontmatter cache from canon/outline.yaml edits (0 chapter re-reads on outline edit)', () => {
    const { root, chaptersDir, settingsDir, projectYaml } = makeTempProject();
    const canonDir = path.join(root, 'canon');
    mkdirSync(canonDir, { recursive: true });
    const chapterFiles: string[] = [];
    const outlineChapters: string[] = ['novel:', '  chapters:'];
    for (let i = 1; i <= 12; i += 1) {
      const id = `ch-${String(i).padStart(2, '0')}`;
      const f = path.join(chaptersDir, `${id}.md`);
      writeFileSync(f, `---\ntitle: Chapter ${i}\n---\nBody ${i}\n`, 'utf8');
      chapterFiles.push(f);
      outlineChapters.push(
        `    - id: ${id}`,
        `      sort_order: ${i - 1}`,
        '      sections:',
        `        - content_file: chapters/${id}.md`,
      );
    }
    const outlineShard = path.join(canonDir, 'outline.yaml');
    writeFileSync(outlineShard, outlineChapters.join('\n'), 'utf8');
    ageTree(
      root,
      [
        projectYaml,
        outlineShard,
        path.join(settingsDir, 'writing-rules.json'),
        path.join(chaptersDir, 'ch-1.md'),
        path.join(chaptersDir, 'ch-2.md'),
        ...chapterFiles,
      ],
      [chaptersDir, settingsDir, canonDir],
    );
    resetChapterTrackCacheStats();

    // 1. Cold build populates both chapterMap and per-chapter frontmatter cache.
    const cold = buildProjectChapterTrackMap(root);
    expect(cold.size).toBeGreaterThanOrEqual(12);
    const afterCold = getChapterTrackCacheStats();
    expect(afterCold.chapterMap.misses).toBe(1);
    expect(afterCold.frontmatter.misses).toBeGreaterThanOrEqual(12);
    expect(afterCold.frontmatter.hits).toBe(0);

    // 2. Editing canon/outline.yaml invalidates chapterMap, yet ALL unchanged chapters hit frontmatter cache (0 misses!).
    writeFileSync(outlineShard, `${outlineChapters.join('\n')}\n# outline edit\n`, 'utf8');
    ageTree(root, [outlineShard], [], 3);
    const afterOutline = buildProjectChapterTrackMap(root);
    expect(afterOutline.get('ch-01')?.ratingScope).toBe('general');
    const statsAfterOutline = getChapterTrackCacheStats();
    expect(statsAfterOutline.chapterMap.misses).toBe(2);
    expect(statsAfterOutline.frontmatter.misses).toBe(afterCold.frontmatter.misses);
    expect(statsAfterOutline.frontmatter.hits).toBeGreaterThanOrEqual(12);

    // 3. Editing one chapter file invalidates ONLY that single chapter frontmatter entry.
    const edited = path.join(chaptersDir, 'ch-05.md');
    writeFileSync(edited, '---\nrating_scope: adult_only\n---\nEdited\n', 'utf8');
    ageTree(root, [edited], [], 2);
    const afterSingleEdit = buildProjectChapterTrackMap(root);
    expect(afterSingleEdit.get('ch-05')?.ratingScope).toBe('adult_only');
    expect(afterSingleEdit.get('ch-06')?.ratingScope).toBe('general');
    const statsAfterSingleEdit = getChapterTrackCacheStats();
    expect(statsAfterSingleEdit.frontmatter.misses).toBe(afterCold.frontmatter.misses + 1);
    expect(statsAfterSingleEdit.frontmatter.hits).toBeGreaterThanOrEqual(
      statsAfterOutline.frontmatter.hits + 11,
    );
  });
});
