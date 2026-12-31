import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import {
  buildCoarseScan,
  computeMentionSignals,
  type MentionCardIndexEntry,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

const TEST_HOME = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs'),
    paths = process.getBuiltinModule('node:path');
  const parent = process.env.TEMP ?? process.env.TMP;
  if (!parent || !paths.isAbsolute(parent)) throw new Error('owned private temp root required');
  return fs.mkdtempSync(paths.join(parent, 'mention-d4-'));
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => TEST_HOME };
  return { ...redirected, default: redirected };
});
vi.mock('electron', () => ({ app: { getPath: () => TEST_HOME, isPackaged: false } }));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  queryMentionLedger,
  readMentionBasisJson,
  upsertEpisodeMentions,
  type MentionRowInsert,
} from '@closure/storage-engine/db/mentionLedgerRepository';
import { recordEpisodeMentionsCore } from '../main/db/mentionLedgerMaterialize';
import {
  assertMentionScanWork,
  buildBoundedMentionCoarseScan,
  MENTION_SCAN_LIMITS,
  MentionScanWorkLimitError,
} from '../main/db/mentionSourceQualification';
import { appendMentionQualificationOutput } from '../main/ipc/toolHandlers/mentionSourceRead';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { rmBestEffort } from './rmBestEffort';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) revokePath(root);
});
afterAll(() => {
  closeDb();
  rmBestEffort(TEST_HOME);
});

function registeredProject(name = 'Hero') {
  const root = mkdtempSync(path.join(TEST_HOME, 'project-'));
  roots.push(root);
  allowPath(root);
  const document = createEmptyProjectDocument('Mention D4');
  Object.assign(document, { asset_cards: [{ id: 'hero', type: 'character', name }] });
  saveProject(root, document);
  mkdirSync(path.join(root, 'chapters'));
  writeFileSync(path.join(root, 'chapters/one.md'), `${name} appears.`);
  const project = ensureProject({
    name: document.meta.name,
    type: 'novel',
    localFingerprint: root,
    path: root,
  });
  return { root, projectId: project.projectId };
}
const row = (coarseCount: number): MentionRowInsert => ({
  entryId: 'hero',
  presence: 'mentioned',
  declared: 0,
  presenceShot: 0,
  coarseHit: 1,
  planLinked: 0,
  coarseCount,
  stateChanged: 0,
  source: 'conservative',
});
function signals(episodeId: string) {
  return computeMentionSignals({
    episodeId,
    cardIndex: [{ entryId: 'hero', name: 'Hero' }],
    declaration: { present: [], mentioned: [], synopsis: 'Author declaration.' },
    channelFacts: [
      {
        entryId: 'hero',
        coarseCount: 1,
        presenceShot: false,
        planLinked: false,
        stateChanged: false,
      },
    ],
  });
}
function snapshot(db: Database.Database, projectId: string, episodeId: string) {
  return {
    rows: db
      .prepare(
        'SELECT * FROM closure_mention WHERE project_id = ? AND episode_id = ? ORDER BY entry_id',
      )
      .all(projectId, episodeId),
    product: db
      .prepare('SELECT * FROM closure_mention_signals WHERE project_id = ? AND episode_id = ?')
      .get(projectId, episodeId),
  };
}

it.each(['rows-and-signals', 'rows-only', 'empty-replacement'] as const)(
  'legacy replacement rejects second connection generation installed after precheck: %s',
  (mode) => {
    const { projectId } = registeredProject();
    const episodeId = 'legacy-race',
      db = getDb();
    const originalSignals = signals(episodeId);
    expect(originalSignals.length).toBeGreaterThan(0);
    upsertEpisodeMentions(projectId, episodeId, [row(1)], originalSignals);
    // The caller's actual precheck sees no generation. The competing connection
    // commits after the repository is entered, immediately before its transaction starts.
    expect(readMentionBasisJson(projectId, episodeId)).toBeNull();
    const other = new Database(db.name);
    let installed: ReturnType<typeof snapshot> | undefined;
    const actualTransaction = db.transaction.bind(db);
    try {
      vi.spyOn(db, 'transaction').mockImplementationOnce(((
        ...args: Parameters<typeof db.transaction>
      ) => {
        other
          .transaction(() => {
            other
              .prepare(
                'UPDATE closure_mention SET coarse_count = 7 WHERE project_id = ? AND episode_id = ?',
              )
              .run(projectId, episodeId);
            // Occupancy sentinel only: this fixture never claims native/source qualification.
            other
              .prepare(
                'UPDATE closure_mention_signals SET basis_json = ?, updated_at = ? WHERE project_id = ? AND episode_id = ?',
              )
              .run(
                '{"generation":"other-connection-original"}',
                '2001-01-01 00:00:00',
                projectId,
                episodeId,
              );
          })
          .immediate();
        installed = snapshot(other, projectId, episodeId);
        return actualTransaction(...args);
      }) as typeof db.transaction);
      expect(() =>
        upsertEpisodeMentions(
          projectId,
          episodeId,
          mode === 'empty-replacement' ? [] : [row(99)],
          mode === 'rows-only' ? undefined : [],
        ),
      ).toThrow('mention-native-generation-replacement-required');
      expect(installed).toBeDefined();
      expect(snapshot(db, projectId, episodeId)).toEqual(installed);
      expect(queryMentionLedger(projectId, { episodeId })[0]?.coarseCount).toBe(7);
      expect(readMentionBasisJson(projectId, episodeId)).toBe(
        '{"generation":"other-connection-original"}',
      );
    } finally {
      other.close();
    }
  },
);

it('signal formatting retains every original author detail before appended qualification notes', () => {
  const original = '## 申报对拍信号\r\n- Hero：正文有名，申报缺失\r\n- Old Gate：计划登场未写成';
  const output = appendMentionQualificationOutput(
    original,
    [
      {
        episodeId: 'ep-old',
        byteAssembly: 'unverified',
        historicalQualification: 'unverified',
        nativeCompletion: 'unverified',
      },
      {
        episodeId: 'ep-stale',
        byteAssembly: 'stale',
        historicalQualification: 'unverified',
        nativeCompletion: 'unverified',
      },
    ],
    'signals',
  );
  expect(output.slice(0, original.length)).toBe(original);
  expect(output).toContain('ep-old: 缺少原始生产证明，未核实');
  expect(output).toContain('ep-stale: 来源已变化，账目过时');
  expect(output).toContain('空信号不表示申报与正文一致');
  expect(output.indexOf('_出场账资格')).toBeGreaterThan(original.length);
});

it('empty signal and ledger formatting preserves original text without inventing complete coverage', () => {
  const empty = '近期没有已登记信号。';
  expect(appendMentionQualificationOutput(empty, [], 'signals')).toBe(
    `${empty}\n\n申报、计划与世界通道尚缺原始完成证明；信号仅供作者全览参考。空信号不表示申报与正文一致。`,
  );
  expect(appendMentionQualificationOutput('原始账本明细', [], 'ledger')).toBe('原始账本明细');
});

function rejectsUnit(
  body: string,
  cards: readonly MentionCardIndexEntry[],
  unit: MentionScanWorkLimitError['unit'],
) {
  let caught: unknown;
  try {
    buildBoundedMentionCoarseScan(body, cards);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(MentionScanWorkLimitError);
  expect(caught).toMatchObject({ message: 'mention-scan-work-limit', unit });
}

it('coarse scan admission counts overlapping and cross-card raw matches but deduplicates each cards aliases', () => {
  const cards = [
    { entryId: 'one', name: 'a', aliases: ['a', 'aa', ''] },
    { entryId: 'two', name: 'a' },
  ];
  expect(assertMentionScanWork('aaaa', cards)).toEqual({
    bodyCodeUnits: 4,
    needles: 3,
    searchCodeUnitPairs: 20,
    matches: 11,
  });
  expect(buildBoundedMentionCoarseScan('aaaa', cards)).toEqual(buildCoarseScan('aaaa', cards));
});

it('coarse scan raw match boundary accepts the exact cap and refuses the next short-name hit', () => {
  const cards = [{ entryId: 'hero', name: 'a' }];
  const body = 'a'.repeat(MENTION_SCAN_LIMITS.matches);
  expect(assertMentionScanWork(body, cards).matches).toBe(MENTION_SCAN_LIMITS.matches);
  expect(buildBoundedMentionCoarseScan(body, cards).get('hero')).toBe(MENTION_SCAN_LIMITS.matches);
  rejectsUnit(body + 'a', cards, 'matches');
  // The budget covers candidates before overlap resolution, not the much smaller final count.
  rejectsUnit(
    'a'.repeat(MENTION_SCAN_LIMITS.matches / 2 + 1),
    [{ entryId: 'hero', name: 'a', aliases: ['aa'] }],
    'matches',
  );
});

it('coarse scan refuses bounded body card alias needle and search-work units before collecting matches', () => {
  rejectsUnit('a'.repeat(MENTION_SCAN_LIMITS.bodyCodeUnits + 1), [], 'body-code-units');
  rejectsUnit(
    '',
    Array.from({ length: MENTION_SCAN_LIMITS.cards + 1 }, (_, index) => ({
      entryId: String(index),
      name: 'z',
    })),
    'cards',
  );
  rejectsUnit(
    '',
    [
      {
        entryId: 'hero',
        name: 'z',
        aliases: Array(MENTION_SCAN_LIMITS.aliasesPerCard + 1).fill('z'),
      },
    ],
    'aliases-per-card',
  );
  rejectsUnit(
    '',
    [{ entryId: 'hero', name: 'z'.repeat(MENTION_SCAN_LIMITS.needleCodeUnits + 1) }],
    'needle-code-units',
  );
  rejectsUnit(
    '',
    Array.from({ length: MENTION_SCAN_LIMITS.needles + 1 }, (_, index) => ({
      entryId: String(index),
      name: 'z',
    })),
    'needles',
  );
  rejectsUnit(
    'a'.repeat(4096),
    Array.from({ length: 65 }, (_, index) => ({ entryId: String(index), name: 'z'.repeat(256) })),
    'search-code-unit-pairs',
  );
});

it('legacy producer work refusal preserves real SQLite rows signals and null basis instead of writing zero proof', async () => {
  const { root, projectId } = registeredProject('a'),
    episodeId = 'legacy-limit';
  const originalSignals = signals(episodeId);
  expect(originalSignals.length).toBeGreaterThan(0);
  upsertEpisodeMentions(projectId, episodeId, [row(3)], originalSignals);
  const before = snapshot(getDb(), projectId, episodeId);
  const body = 'a'.repeat(MENTION_SCAN_LIMITS.matches + 1);
  writeFileSync(path.join(root, 'chapters/one.md'), body);
  const documentBefore = readFileSync(path.join(root, 'project.yaml'));
  await expect(
    recordEpisodeMentionsCore(projectId, root, episodeId, { draftText: body }),
  ).rejects.toMatchObject({ message: 'mention-scan-work-limit', unit: 'matches' });
  expect(snapshot(getDb(), projectId, episodeId)).toEqual(before);
  expect(readMentionBasisJson(projectId, episodeId)).toBeNull();
  expect(readFileSync(path.join(root, 'chapters/one.md'), 'utf8')).toBe(body);
  expect(readFileSync(path.join(root, 'project.yaml'))).toEqual(documentBefore);
});

it('cancelled coarse scan refuses before returning a zero or partial count', () => {
  const controller = new AbortController();
  controller.abort(new Error('cancelled scan'));
  expect(() => buildBoundedMentionCoarseScan('', [], controller.signal)).toThrow('cancelled scan');
});
