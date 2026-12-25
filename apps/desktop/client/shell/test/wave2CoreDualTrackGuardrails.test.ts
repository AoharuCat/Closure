import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  generateTextPayloadSchema,
  type CliTurnInput,
  type NativeDialoguePorts,
  type RelationshipGraph,
} from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () => `${process.cwd()}${process.platform === 'win32' ? '\\' : '/'}test-tmp-w2-dual-track`,
);
const WATCHED = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (orig) => {
  const actual = await orig<typeof import('node:os')>();
  const h = { ...actual, homedir: () => TEST_HOME };
  return { ...h, default: h };
});
vi.mock('electron', () => ({ app: { getPath: () => TEST_HOME, isPackaged: false } }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: () => ({
    keyId: 'k1',
    modelId: 'm1',
    protocol: 'openai-compatible',
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'sk-test',
  }),
}));
vi.mock('../main/ipc/projectIpc', () => ({
  getSenderWatchedProjectDir: () => WATCHED.dir || undefined,
}));

import { closeDb, getDb } from '../main/db/index';
import {
  ensureClosureRelationRatingScopeColumn,
  relationGraphRows,
} from '../main/db/relationIndexer';
import { searchRelations } from '../main/db/relationRetrieval';
import {
  canManageAuthorDualTrackProject,
  coerceCreateSessionInputTrackScope,
  enforceRawPdfExportHtmlForTrack,
  isAdultScopedSessionMeta,
  resolveAuthorSafeDeleteAllowAdult,
  resolveConservativeArtifactRatingScope,
  resolveEnhancedConfigForSessionTrack,
  resolveWorkbenchDraftAllowAdult,
} from '../main/ipc/dualTrackShellHelpers';
import { allowWritableProjectRoot, revokeWritableProjectRoot } from '../main/core/pathGuard';
import {
  SHOWCASE_SANDBOX_SUBDIR,
  ShowcaseSandboxReadonlyError,
} from '../main/core/showcaseExecutionPolicy';
import { sessionHistoryReadHandler } from '../main/ipc/toolHandlers/sessionRecallHandlers';
import { BrowserSnapshotStore } from '../main/research/browser/snapshotStore';
import { ClosurePiAuthority } from '../main/runtime/piDurable/authority';
import { applyClosurePiHostSchema } from '../main/runtime/piDurable/hostSchema';
import {
  __setNativeRoutingPortsForTest,
  runRoutedHostContextOneShot,
  runRoutedNativeOneShot,
} from '../main/runtime/piDurable/nativeOneShotRouting';
import {
  currentOneShotRoutingHints,
  pickCliTavernPrepHints,
  resolveTavernCarrierHints,
  runWithOneShotRoutingHints,
} from '../main/runtime/piDurable/oneShotRoutingContext';
import { BetterSqliteAdapter } from '../main/runtime/piDurable/sqliteAdapter';
import { WorkbenchDraftStore } from '../main/runtime/piDurable/workbenchDrafts';
import { readWorkbenchDiscussion } from '../main/runtime/piDurable/workbenchDiscussion';
import { applyCliTavernToTurnInput } from '../main/runtime/tavernCompat/carrier/cliTavernL1L2Bridge';

const tmps: string[] = [];
const mkTmp = (p: string) => {
  const d = mkdtempSync(path.join(os.tmpdir(), p));
  tmps.push(d);
  return d;
};
const mkShowcase = () => {
  const d = path.join(mkTmp('closure-w2-00000-'), SHOWCASE_SANDBOX_SUBDIR);
  mkdirSync(d, { recursive: true });
  return d;
};

function seedProject(
  dir: string,
  profile: 'dual_track_hybrid' | 'public_serialized',
  adultCh?: string,
): void {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
  );
  const adultYaml = adultCh
    ? `\n    - id: "${adultCh}"\n      title: "番外"\n      distributionMode: internal_unlocked\n      ratingScope: adult_only`
    : '';
  writeFileSync(
    path.join(dir, 'project.yaml'),
    `meta:\n  id: proj-test\n  name: Test\nnovel:\n  chapters:\n    - id: "1"\n      title: "首章"\n      distributionMode: public_mainline${adultYaml}\n`,
  );
}

function seedSession(
  dir: string,
  id: string,
  extra: { trackScope?: 'public' | 'adult'; boundChapterId?: string },
): void {
  const sdir = path.join(dir, WORKSPACE_DIRECTORY_NAME, 'sessions');
  mkdirSync(sdir, { recursive: true });
  const now = Date.now();
  const meta = {
    id,
    title: id,
    agentName: 'writer',
    projectPath: dir,
    status: 'idle',
    sessionRole: 'primary',
    ...extra,
    children: [],
    createdAt: now - 60_000,
    updatedAt: now,
  };
  writeFileSync(path.join(sdir, `${id}.meta.json`), JSON.stringify(meta));
  writeFileSync(
    path.join(sdir, `${id}.jsonl`),
    `${JSON.stringify({ role: 'user', content: id, timestamp: now })}\n`,
  );
}

afterEach(() => {
  __setNativeRoutingPortsForTest(undefined);
  WATCHED.dir = '';
  for (const d of tmps.splice(0)) {
    revokeWritableProjectRoot(d);
    rmSync(d, { recursive: true, force: true });
  }
});
afterAll(() => {
  closeDb();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('Wave 2C-1 Core Dual-Track Guardrails', () => {
  it('X-1/X-2: forwards targetChapterId and tavernBypass through native/CLI one-shot routing and generateTextPayloadSchema', async () => {
    const req = { model: 'm1', messages: [{ role: 'user' as const, content: '续写' }] };
    const ref = { keyId: 'k1', modelId: 'm1' };
    expect(
      generateTextPayloadSchema.parse({
        ref,
        request: req,
        targetChapterId: '12.5',
        tavernBypass: true,
      }),
    ).toMatchObject({ targetChapterId: '12.5', tavernBypass: true });

    const spy = vi.fn(async (r: Record<string, unknown>) => ({
      modelRef: ref,
      content: `${String(r.targetChapterId)}:${String(r.effectiveRatingTrack)}:${String(r.tavernBypass)}`,
      finishReason: 'stop' as const,
      replayed: false,
    }));
    __setNativeRoutingPortsForTest({
      supportsNativeModel: async () => true,
      runNativeOneShot: spy,
    } as unknown as NativeDialoguePorts);

    const out = await runRoutedNativeOneShot({
      projectPath: 'C:/tmp/proj',
      source: 'x1',
      invocationKey: 'k1',
      attempt: 1,
      modelRef: ref,
      system: 'sys',
      history: undefined,
      user: 'usr',
      origin: { lane: 'dialogue' },
      targetChapterId: '12.5',
      effectiveRatingTrack: 'dual_track_adult',
      roleId: 'writer',
      tavernBypass: true,
    });
    expect(out.content).toBe('12.5:dual_track_adult:true');
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ targetChapterId: '12.5', roleId: 'writer', tavernBypass: true }),
    );

    const dir = mkTmp('closure-w2-x2-');
    seedProject(dir, 'dual_track_hybrid', '12.5');
    WATCHED.dir = dir;
    const hostOut = await runRoutedHostContextOneShot(
      { ref, request: req, targetChapterId: '12.5', tavernBypass: true },
      7,
    );
    expect(hostOut.text).toBe('12.5:dual_track_adult:true');

    runWithOneShotRoutingHints(
      { targetChapterId: '12.5', effectiveRatingTrack: 'dual_track_adult', tavernBypass: true },
      () => {
        expect(currentOneShotRoutingHints()?.targetChapterId).toBe('12.5');
        expect(pickCliTavernPrepHints(undefined).targetChapterId).toBe('12.5');
        expect(resolveTavernCarrierHints(undefined, { projectPath: dir })).toMatchObject({
          targetChapterId: '12.5',
          bypass: true,
        });
      },
    );

    const cli = applyCliTavernToTurnInput({
      projectPath: dir,
      system: 'orig-sys',
      prompt: 'orig',
      tavernBypass: true,
    } as unknown as CliTurnInput & { tavernBypass: boolean });
    expect(cli.prepared).toBeNull();
    expect(cli.runInput.system).toBe('orig-sys');
  });

  it('1A/1B: coerces session trackScope Fail-Closed, blocks authority widening, and isolates adult sessions in recall', async () => {
    const pubDir = mkTmp('closure-w2-pub-');
    seedProject(pubDir, 'public_serialized');
    const hybDir = mkTmp('closure-w2-hyb-');
    seedProject(hybDir, 'dual_track_hybrid', '12.5');

    expect(
      coerceCreateSessionInputTrackScope({ projectPath: mkShowcase(), trackScope: 'adult' })
        .trackScope,
    ).toBe('public');
    expect(
      coerceCreateSessionInputTrackScope({ projectPath: pubDir, trackScope: 'adult' }).trackScope,
    ).toBe('public');
    expect(coerceCreateSessionInputTrackScope({ projectPath: hybDir }).trackScope).toBe('public');
    expect(
      coerceCreateSessionInputTrackScope({
        projectPath: hybDir,
        trackScope: 'adult',
        boundChapterId: '12.5.md',
      }),
    ).toMatchObject({ trackScope: 'adult', boundChapterId: '12.5' });

    const adapter = BetterSqliteAdapter.open(':memory:');
    try {
      const now = 1_700_000_000_000;
      adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, now));
      const auth = new ClosurePiAuthority(adapter, {
        defaultActor: 'author',
        defaultProjectPath: hybDir,
        now: () => now,
      });
      const baseSpec = {
        scope: 'conversation' as const,
        scopeId: 'conv-1',
        actor: 'author',
        projectPath: hybDir,
        permissions: ['discussion'],
      };
      adapter.transactionSync((tx) => {
        auth.setAuthorityInTx(tx, { ...baseSpec, trackScope: 'public' });
        expect(() => auth.setAuthorityInTx(tx, { ...baseSpec, trackScope: 'adult' })).toThrow(
          /trackScope/,
        );
      });
    } finally {
      await adapter.close();
    }

    expect(isAdultScopedSessionMeta(hybDir, { trackScope: 'adult' })).toBe(true);
    expect(isAdultScopedSessionMeta(hybDir, { boundChapterId: '12.5' })).toBe(true);
    expect(isAdultScopedSessionMeta(hybDir, { trackScope: 'public' })).toBe(false);

    allowWritableProjectRoot(hybDir);
    seedSession(hybDir, 'sess-current', { trackScope: 'public' });
    seedSession(hybDir, 'sess-public', { trackScope: 'public' });
    seedSession(hybDir, 'sess-adult', { trackScope: 'adult', boundChapterId: '12.5' });
    const res = await sessionHistoryReadHandler({
      params: { sessionAction: 'list' },
      projectDir: hybDir,
      sessionId: 'sess-current',
      abort: new AbortController().signal,
    });
    expect(res.output).toContain('sess-public');
    expect(res.output).not.toContain('sess-adult');
  });

  it('7A: workbenchDrafts stamps ratingScope, denies adult write under !allowAdult, and filters discover/read/radar', async () => {
    const adapter = BetterSqliteAdapter.open(':memory:');
    try {
      adapter.transactionSync((tx) => {
        applyClosurePiHostSchema(tx, 1_700_000_000_000);
        const store = new WorkbenchDraftStore('work-1', () => 1_700_000_000_000);
        const base = {
          id: 'draft-pub',
          title: '公开章节',
          body: '清晨微风拂过广场。',
          status: 'candidate' as const,
          discussionRefs: [],
          excluded: false,
          deleted: false,
        };
        const pub = store.write(
          tx,
          's-pub',
          { draft: base, expectedVersion: 0 },
          { allowAdult: false },
        );
        expect((pub as unknown as { ratingScope?: string }).ratingScope).toBe('general');
        const bad = { ...base, id: 'draft-bad', title: 'R18 私密', body: '露骨成人 R18 描写' };
        expect(() =>
          store.write(tx, 's-pub', { draft: bad, expectedVersion: 0 }, { allowAdult: false }),
        ).toThrow('workbench-draft-adult-write-denied');
        const adDraft = { ...base, id: 'draft-adult', title: '番外', body: '成人轨道专属草稿' };
        const adult = store.write(
          tx,
          's-adult',
          { draft: adDraft, expectedVersion: 0 },
          { allowAdult: true },
        );
        expect((adult as unknown as { ratingScope?: string }).ratingScope).toBe('adult_only');
        const ref = { sessionId: 's-adult', draftId: 'draft-adult', version: 1 };
        expect(store.read(tx, ref, { allowAdult: false })).toBeUndefined();
        expect(store.read(tx, ref, { allowAdult: true })?.id).toBe('draft-adult');
        expect(
          store.discover(tx, '', 0, 20, { allowAdult: false }).drafts.map((d) => d.id),
        ).toEqual(['draft-pub']);
        expect(
          store
            .discover(tx, '', 0, 20, { allowAdult: true })
            .drafts.map((d) => d.id)
            .sort(),
        ).toEqual(['draft-adult', 'draft-pub']);
        expect(
          store.summarizeForRadar(tx, 10, false, { allowAdult: false }).map((r) => r.draftId),
        ).toEqual(['draft-pub']);
        expect(
          store
            .summarizeForRadar(tx, 10, false, { allowAdult: true })
            .map((r) => r.draftId)
            .sort(),
        ).toEqual(['draft-adult', 'draft-pub']);
      });
    } finally {
      await adapter.close();
    }
  });

  it('6A/5A/7B: filters closure_relation rating_scope, flags adult snapshot text, blocks 00000 snapshot write, and sanitizes/blocks raw PDF html', async () => {
    const legacy = new Database(':memory:');
    legacy.exec(
      `CREATE TABLE closure_relation (relation_id TEXT PRIMARY KEY, project_id TEXT, src_entry_id TEXT, tgt_entry_id TEXT, relation_type TEXT, source TEXT NOT NULL DEFAULT 'graph')`,
    );
    ensureClosureRelationRatingScopeColumn(legacy);
    const cols = legacy.pragma('table_info(closure_relation)') as Array<{ name: string }>;
    expect(cols.some((c) => c.name === 'rating_scope')).toBe(true);
    legacy.close();

    const graph: RelationshipGraph = {
      nodes: [
        { id: 'n1', assetCardId: 'c1', label: '主角', type: 'character', locked: false },
        { id: 'n2', assetCardId: 'c2', label: '同伴', type: 'character', locked: false },
        { id: 'n3', assetCardId: 'c3', label: '隐藏', type: 'character', locked: false },
      ],
      edges: [
        { id: 'e1', from: 'n1', to: 'n2', relationType: 'alliance', locked: false, sourceRefs: [] },
        { id: 'e2', from: 'n1', to: 'n3', relationType: 'romance', locked: false, sourceRefs: [] },
      ],
      version: 0,
      updatedBy: 'user',
    };
    const rows = relationGraphRows(graph, 'p1', new Set(), new Set(['c3']));
    expect(rows.find((r) => r.tgt_entry_id === 'c2')?.rating_scope).toBe('general');
    expect(rows.find((r) => r.tgt_entry_id === 'c3')?.rating_scope).toBe('adult_only');

    const db = getDb();
    db.prepare(`DELETE FROM closure_relation WHERE project_id='p1'`).run();
    db.prepare(`DELETE FROM closure_entry WHERE project_id='p1'`).run();
    const ins = db.prepare(
      `INSERT INTO closure_entry (entry_id,project_id,entry_type,source_kind,name,body_text,visibility,rating_scope) VALUES (?,'p1','character','setting_card',?,'ok','known',?)`,
    );
    ins.run('c1', '主角', 'general');
    ins.run('c2', '同伴', 'general');
    ins.run('c3', '隐藏', 'adult_only');
    const insRel = db.prepare(
      `INSERT INTO closure_relation (relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,source,rating_scope) VALUES (?,'p1',?,?,?,'graph',?)`,
    );
    for (const r of rows) {
      insRel.run(r.relation_id, r.src_entry_id, r.tgt_entry_id, r.relation_type, r.rating_scope);
    }
    const pubHits = searchRelations('p1', 'c1', {
      depth: 2,
      budget: 10,
      planning: true,
      allowAdult: false,
    });
    const adHits = searchRelations('p1', 'c1', {
      depth: 2,
      budget: 10,
      planning: true,
      allowAdult: true,
    });
    expect(pubHits.hits.map((h) => h.entryId)).toEqual(['c2']);
    expect(adHits.hits.map((h) => h.entryId).sort()).toEqual(['c2', 'c3']);
    expect(
      resolveConservativeArtifactRatingScope({
        allowAdult: false,
        url: 'https://example.com/p',
        text: '这是一段包含 R18 露骨成人色情内容的正文',
      }),
    ).toBe('adult_only');

    const store = new BrowserSnapshotStore({ registerSnapshot: vi.fn() });
    const meta = {
      sessionId: 's1',
      projectId: '00000',
      parentId: 'p',
      url: 'https://example.com',
      capturedAt: new Date().toISOString(),
    };
    await expect(
      store.save(
        { projectDir: mkShowcase(), projectId: '00000', parentId: 'p' },
        meta as never,
        Buffer.alloc(32),
        'hello',
        {},
        new AbortController().signal,
      ),
    ).rejects.toThrow(ShowcaseSandboxReadonlyError);

    const stripped = enforceRawPdfExportHtmlForTrack(
      '<p>公开段</p><section data-rating-scope="adult_only">成人私密段</section>',
      false,
    );
    expect(stripped.ok).toBe(true);
    if (stripped.ok) {
      expect(stripped.html).toContain('公开段');
      expect(stripped.html).not.toContain('成人私密段');
    }
    expect(enforceRawPdfExportHtmlForTrack('<p>露骨 R18 成人色情段落</p>', false).ok).toBe(false);
  });

  it('4A/6B: unlocks dual_track_hybrid book-level author UI management while keeping public_serialized and 00000 Fail-Closed', () => {
    const hybDir = mkTmp('closure-w2-mgr-hyb-');
    seedProject(hybDir, 'dual_track_hybrid');
    const pubDir = mkTmp('closure-w2-mgr-pub-');
    seedProject(pubDir, 'public_serialized');
    expect(canManageAuthorDualTrackProject(hybDir, false)).toBe(true);
    expect(canManageAuthorDualTrackProject(pubDir, false)).toBe(false);
    expect(canManageAuthorDualTrackProject(mkShowcase(), true)).toBe(false);

    // NB2 & Finding 2: explicit allowAdult=true clamped on public_serialized/00000; fail_closed fallback never escalates dual_track_hybrid or 00000
    const scDir = mkShowcase();
    expect(resolveAuthorSafeDeleteAllowAdult(pubDir, true)).toBe(false);
    expect(resolveAuthorSafeDeleteAllowAdult(scDir, true)).toBe(false);
    expect(resolveWorkbenchDraftAllowAdult(pubDir, 's1', true)).toBe(false);
    expect(resolveWorkbenchDraftAllowAdult(scDir, 's1', true)).toBe(false);
    const trackedCfg = {
      manualEnabled: false,
      r18TagDirectTrigger: false,
      sexAuto: { enabled: false, threshold: 0.7 },
      violenceAuto: { enabled: false, threshold: 0.7 },
      tracks: {
        all_ages: { r18TagDirectTrigger: false, manualEnabled: false },
        r18: { r18TagDirectTrigger: true, manualEnabled: true },
      },
    } as never;
    expect(
      resolveEnhancedConfigForSessionTrack(hybDir, trackedCfg, { writingRulesR18: true }).config
        .r18TagDirectTrigger,
    ).toBe(false);
    expect(
      resolveEnhancedConfigForSessionTrack(scDir, trackedCfg, { writingRulesR18: true }).config
        .r18TagDirectTrigger,
    ).toBe(false);
  });

  it('Finding 3: readWorkbenchDiscussion rejects adult conversations under !allowAdult and sanitizes restricted blocks', async () => {
    const hybDir = mkTmp('closure-w2-disc-');
    seedProject(hybDir, 'dual_track_hybrid', '12.5');
    seedSession(hybDir, 'sess-adult-disc', { trackScope: 'adult', boundChapterId: '12.5' });
    const adapter = BetterSqliteAdapter.open(':memory:');
    try {
      const now = 1_700_000_000_000;
      adapter.transactionSync((tx) => {
        applyClosurePiHostSchema(tx, now);
        tx.execSync(
          'CREATE TABLE entries (conversation_id INTEGER NOT NULL, id INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY (conversation_id, id))',
        );
        tx.runSync(
          `INSERT INTO closure_pi_session_map (project_path, map_kind, business_id, conversation_id, created_at_ms) VALUES (?, 'session', ?, ?, ?)`,
          hybDir,
          'sess-adult-disc',
          '101',
          now,
        );
        tx.runSync(
          `INSERT INTO entries (conversation_id, id, record) VALUES (101, 1, ?)`,
          JSON.stringify({ text: '成人讨论秘密内容' }),
        );
        tx.runSync(
          `INSERT INTO closure_pi_session_map (project_path, map_kind, business_id, conversation_id, created_at_ms) VALUES (?, 'session', ?, ?, ?)`,
          hybDir,
          'sess-pub-disc',
          '102',
          now,
        );
        tx.runSync(
          `INSERT INTO entries (conversation_id, id, record) VALUES (102, 1, ?)`,
          JSON.stringify({
            text: '公开段落<!-- ADULT_ONLY -->私密片段<!-- /ADULT_ONLY -->',
          }),
        );
        expect(() =>
          readWorkbenchDiscussion(
            tx,
            hybDir,
            { conversationId: '101', entryId: '1' },
            { allowAdult: false },
          ),
        ).toThrow('workbench-discussion-adult-track-denied');
        expect(
          readWorkbenchDiscussion(
            tx,
            hybDir,
            { conversationId: '101', entryId: '1' },
            { allowAdult: true },
          ),
        ).toContain('成人讨论秘密内容');
        const sanitized = readWorkbenchDiscussion(
          tx,
          hybDir,
          { conversationId: '102', entryId: '1' },
          { allowAdult: false },
        );
        expect(sanitized).toContain('公开段落');
        expect(sanitized).not.toContain('私密片段');
      });
    } finally {
      await adapter.close();
    }
  });

  it('Static source scan: bans `allowAdult !== false` across apps/desktop/client/shell/main/**', () => {
    const root = path.resolve(__dirname, '..', 'main');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (
          e.isFile() &&
          e.name.endsWith('.ts') &&
          /allowAdult\s*!==\s*false/.test(readFileSync(full, 'utf8'))
        ) {
          hits.push(path.relative(root, full).replace(/\\/g, '/'));
        }
      }
    };
    walk(root);
    expect(hits).toEqual([]);
  });
});
