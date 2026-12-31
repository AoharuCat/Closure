import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () =>
    (process.env.TEMP ?? os.tmpdir()) +
    (process.platform === 'win32' ? '\\' : '/') +
    `test-tmp-craft-skill-refs-${process.pid}`,
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: {
    getPath: (_name: string) => TEST_HOME,
    isPackaged: false,
  },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  BUNDLED_SKILL_REF_CRAFT_ID_PREFIX,
  CRAFT_KB_SUPPORTED_LOCALES,
  CRAFT_SEARCHABLE_SKILL_IDS,
  _setBundledSkillsDirForTest,
  _setCraftKbBundledDirForTest,
  _setCraftKbUserDirForTest,
  getCraftKbBundledDir,
  listBundledCraftMdFiles,
  listBundledSkillReferenceDocs,
  listCraftMdFiles,
  setActiveCraftKbLocale,
  setExtraBundledSkillRoots,
} from '@closure/storage-engine/db/craftKbPaths';
import { parseCraftMd } from '@closure/storage-engine/db/craftMd';
import { searchBundledSkillReferenceDocs, searchCraft } from '../main/db/closureCraftRetrieval';
import {
  craftCatalogReadHandler,
  craftDocReadHandler,
  queryCraftHandler,
} from '../main/ipc/toolHandlers/closureCraftHandlers';

let sqliteUsable = true;
try {
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const USER_CRAFT_DIR = path.join(TEST_HOME, 'user-craft-kb');
const PROJECT_DIR = path.join(TEST_HOME, 'proj');

function resetEnv(): void {
  closeDb();
  resetSqliteVecState();
  _setCraftKbBundledDirForTest(undefined);
  _setBundledSkillsDirForTest(undefined);
  _setCraftKbUserDirForTest(USER_CRAFT_DIR);
  setExtraBundledSkillRoots([]);
  setActiveCraftKbLocale('zh-CN');
  rmBestEffort(TEST_HOME);
  mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
  mkdirSync(USER_CRAFT_DIR, { recursive: true });
  mkdirSync(PROJECT_DIR, { recursive: true });
  writeFileSync(
    path.join(PROJECT_DIR, 'project.yaml'),
    'meta:\n  name: Test Project\n  book_distribution_profile: public_serialized\n',
    'utf-8',
  );
}

describe('Wave 8B P1-6: search_craft cross-index for 3 bundled overlay skills & 10-locale climax settlement sync', () => {
  beforeEach(() => {
    resetEnv();
  });

  afterEach(() => {
    _setCraftKbBundledDirForTest(undefined);
    _setBundledSkillsDirForTest(undefined);
    _setCraftKbUserDirForTest(null);
    setExtraBundledSkillRoots([]);
    setActiveCraftKbLocale('zh-CN');
  });

  afterAll(() => {
    closeDb();
    resetSqliteVecState();
    rmBestEffort(TEST_HOME);
  });

  it('discovers all 26 reference docs across the 6 searchable skills (including screenwriting-craft 01..06 & opening-three-chapters-optimizer 01..04) without polluting craft-kb 39 canonical guides', () => {
    const refs = listBundledSkillReferenceDocs();
    expect(refs).toHaveLength(26);

    const countsBySkill = new Map<string, number>();
    for (const ref of refs) {
      countsBySkill.set(ref.skillId, (countsBySkill.get(ref.skillId) ?? 0) + 1);
      expect(ref.craftId.startsWith(BUNDLED_SKILL_REF_CRAFT_ID_PREFIX)).toBe(true);
      expect(ref.ratingScope).toBe('general');
      expect(ref.title.length).toBeGreaterThan(2);
      expect(ref.summary.length).toBeGreaterThan(20);
      expect(ref.body.length).toBeGreaterThan(200);
      expect(ref.tags.length).toBeGreaterThanOrEqual(2);
    }

    expect(countsBySkill.get('character-naming')).toBe(6);
    expect(countsBySkill.get('narrative-depth-architect')).toBe(4);
    expect(countsBySkill.get('scene-storycraft-director')).toBe(3);
    expect(countsBySkill.get('character-craft-architect')).toBe(3);
    expect(countsBySkill.get('screenwriting-craft')).toBe(6);
    expect(countsBySkill.get('opening-three-chapters-optimizer')).toBe(4);
    expect([...CRAFT_SEARCHABLE_SKILL_IDS]).toEqual([
      'character-naming',
      'narrative-depth-architect',
      'scene-storycraft-director',
      'character-craft-architect',
      'screenwriting-craft',
      'opening-three-chapters-optimizer',
    ]);

    // Existing craft-kb enumeration stays 100% unpolluted (zero skillref:* leakage)
    const canonicalBundled = listBundledCraftMdFiles('zh-CN');
    expect(canonicalBundled).toHaveLength(39);
    const craftMdFiles = listCraftMdFiles('zh-CN');
    expect(craftMdFiles).toHaveLength(39);
    expect(craftMdFiles.some((f) => f.craftId.startsWith(BUNDLED_SKILL_REF_CRAFT_ID_PREFIX))).toBe(
      false,
    );
  });

  it('supports disabling or redirecting bundled skills root for packaged/custom root resolution', () => {
    _setBundledSkillsDirForTest(null);
    expect(listBundledSkillReferenceDocs()).toEqual([]);

    const customSkillsRoot = path.join(TEST_HOME, 'packaged-resources-skills');
    const customRefsDir = path.join(customSkillsRoot, 'character-naming', 'references');
    mkdirSync(customRefsDir, { recursive: true });
    writeFileSync(
      path.join(customRefsDir, 'custom-naming-guide.md'),
      '# 自定义打包命名参考\n\n## 速查摘要\n- 覆盖防撞名与自定义语源测试。\n\n正文内容超过十个字用于验证打包态路径读取。',
      'utf-8',
    );

    _setBundledSkillsDirForTest(customSkillsRoot);
    const customDocs = listBundledSkillReferenceDocs();
    expect(customDocs).toHaveLength(1);
    expect(customDocs[0]?.craftId).toBe('skillref:character-naming/custom-naming-guide');
    expect(customDocs[0]?.title).toBe('自定义打包命名参考');

    const hits = searchBundledSkillReferenceDocs('自定义语源');
    expect(hits.map((h) => h.hit.craftId)).toContain(
      'skillref:character-naming/custom-naming-guide',
    );
  });

  it.skipIf(!sqliteUsable)(
    'searchCraft and queryCraftHandler accurately hit all 13 key topic queries across the 4 overlay skills',
    async () => {
      getDb();

      const expectedHits: ReadonlyArray<{ query: string; expectedCraftIds: readonly string[] }> = [
        {
          query: '角色命名',
          expectedCraftIds: [
            'skillref:character-naming/anti-cliche-and-audit-checklist',
            'skillref:character-naming/cultural-prism-and-closed-sets',
          ],
        },
        {
          query: '防撞名',
          expectedCraftIds: ['skillref:character-naming/anti-cliche-and-audit-checklist'],
        },
        {
          query: '同源悖论',
          expectedCraftIds: ['skillref:narrative-depth-architect/world-axiom-and-paradox'],
        },
        {
          query: '反派80-20',
          expectedCraftIds: ['skillref:narrative-depth-architect/antagonist-dialectic-and-mirror'],
        },
        {
          query: '六大拓扑',
          expectedCraftIds: [
            'skillref:narrative-depth-architect/long-serial-topologies-and-tricks',
          ],
        },
        {
          query: '主角去摄像头化',
          expectedCraftIds: ['skillref:scene-storycraft-director/protagonist-gravity-and-cast'],
        },
        {
          query: '甲提乙附',
          expectedCraftIds: ['skillref:scene-storycraft-director/polyphonic-dialogue-and-climax'],
        },
        {
          query: '微物高潮',
          expectedCraftIds: [
            'skillref:narrative-depth-architect/philosophical-crucible-metaphors',
            'skillref:scene-storycraft-director/polyphonic-dialogue-and-climax',
          ],
        },
        {
          query: '五维残卷',
          expectedCraftIds: ['skillref:scene-storycraft-director/five-relic-lore-and-blueprint'],
        },
        {
          query: '三锚点白描',
          expectedCraftIds: ['skillref:character-craft-architect/visual-prose-and-idles'],
        },
        {
          query: '待机微动作',
          expectedCraftIds: ['skillref:character-craft-architect/visual-prose-and-idles'],
        },
        {
          query: '三层剥洋葱',
          expectedCraftIds: ['skillref:character-craft-architect/three-layer-persona-and-power'],
        },
        {
          query: '主角镜像',
          expectedCraftIds: [
            'skillref:character-craft-architect/mirror-matrix-and-archetype-mashup',
          ],
        },
        {
          query: '六大创作观',
          expectedCraftIds: ['skillref:screenwriting-craft/01-conception-and-premise'],
        },
        {
          query: '人物骨相',
          expectedCraftIds: ['skillref:screenwriting-craft/02-character-bone-and-arc'],
        },
        {
          query: '箱书',
          expectedCraftIds: ['skillref:screenwriting-craft/03-box-script-and-pacing'],
        },
        {
          query: '单场极性',
          expectedCraftIds: ['skillref:screenwriting-craft/04-scene-polarity-and-scenario'],
        },
        {
          query: '去剧本腔',
          expectedCraftIds: ['skillref:screenwriting-craft/06-three-pass-and-anti-script-flavor'],
        },
        {
          query: '跨题材通用公式',
          expectedCraftIds: [
            'skillref:opening-three-chapters-optimizer/01-meta-formula-and-diagnostics',
          ],
        },
        {
          query: '五套范本',
          expectedCraftIds: [
            'skillref:opening-three-chapters-optimizer/02-five-universal-archetype-templates',
          ],
        },
        {
          query: 'Opening Arena',
          expectedCraftIds: [
            'skillref:opening-three-chapters-optimizer/03-composite-blending-and-opening-arena',
          ],
        },
        {
          query: '容量标尺',
          expectedCraftIds: [
            'skillref:opening-three-chapters-optimizer/04-long-serial-capacity-and-map-bridge',
          ],
        },
      ];

      for (const { query, expectedCraftIds } of expectedHits) {
        const hits = await searchCraft(
          query,
          { k: 10, allowAdult: false },
          { resolveModel: () => null, resolveRerankModel: () => null },
        );
        const hitIds = hits.map((h) => h.craftId);
        expect(
          expectedCraftIds.some((id) => hitIds.includes(id)),
          `query="${query}" should match one of [${expectedCraftIds.join(', ')}], got [${hitIds.join(', ')}]`,
        ).toBe(true);

        const handlerRes = await queryCraftHandler({
          params: { query, k: 5 },
          projectDir: PROJECT_DIR,
          sessionId: 'subagent-readonly',
          abort: new AbortController().signal,
        });
        expect(handlerRes.metadata?.count).toBeGreaterThan(0);
        expect(handlerRes.output).not.toContain('未找到与');
      }
    },
  );

  it('search_craft(mode="catalog" | "read") lists and reads full skill reference docs with pathGuard protection', async () => {
    const catalogRes = await craftCatalogReadHandler({
      params: { query: '同源悖论', limit: 20 },
      projectDir: PROJECT_DIR,
      sessionId: 'director-subagent',
      abort: new AbortController().signal,
    });
    expect(catalogRes.metadata?.ok).toBe(true);
    const docs = (catalogRes.metadata?.docs ?? []) as Array<{
      docId: string;
      slug: string;
      title: string;
    }>;
    expect(
      docs.some((d) => d.docId === 'skillref:narrative-depth-architect/world-axiom-and-paradox'),
    ).toBe(true);

    const readById = await craftDocReadHandler({
      params: { docId: 'skillref:narrative-depth-architect/world-axiom-and-paradox' },
      projectDir: PROJECT_DIR,
      sessionId: 'director-subagent',
      abort: new AbortController().signal,
    });
    expect(readById.metadata?.ok).toBe(true);
    expect(readById.metadata?.found).toBe(true);
    expect(readById.output).toContain('资源与危机同源设计');

    const readBySlug = await craftDocReadHandler({
      params: { slug: 'scene-storycraft-director/five-relic-lore-and-blueprint' },
      projectDir: PROJECT_DIR,
      sessionId: 'multi-review-subagent',
      abort: new AbortController().signal,
    });
    expect(readBySlug.metadata?.ok).toBe(true);
    expect(readBySlug.metadata?.found).toBe(true);
    expect(readBySlug.output).toContain('花·羽·沙·杯·冠');

    const readCharCraft = await craftDocReadHandler({
      params: { docId: 'skillref:character-craft-architect/visual-prose-and-idles' },
      projectDir: PROJECT_DIR,
      sessionId: 'director-subagent',
      abort: new AbortController().signal,
    });
    expect(readCharCraft.metadata?.ok).toBe(true);
    expect(readCharCraft.metadata?.found).toBe(true);
    expect(readCharCraft.output).toContain('150 字三锚点白描');
    expect(readCharCraft.output).toContain('idleActions');

    const readOpeningFormula = await craftDocReadHandler({
      params: {
        docId: 'skillref:opening-three-chapters-optimizer/01-meta-formula-and-diagnostics',
      },
      projectDir: PROJECT_DIR,
      sessionId: 'director-subagent',
      abort: new AbortController().signal,
    });
    expect(readOpeningFormula.metadata?.ok).toBe(true);
    expect(readOpeningFormula.metadata?.found).toBe(true);
    expect(readOpeningFormula.metadata?.craftType).toBe('jiezou');
    expect(readOpeningFormula.output).toContain('双拍复合');

    const readOpeningTemplates = await craftDocReadHandler({
      params: {
        slug: 'opening-three-chapters-optimizer/02-five-universal-archetype-templates',
      },
      projectDir: PROJECT_DIR,
      sessionId: 'multi-review-subagent',
      abort: new AbortController().signal,
    });
    expect(readOpeningTemplates.metadata?.ok).toBe(true);
    expect(readOpeningTemplates.metadata?.found).toBe(true);
    expect(readOpeningTemplates.output).toContain('横向对照总表');

    const traversal = await craftDocReadHandler({
      params: { docId: '../skills/character-naming/SKILL.md' },
      projectDir: PROJECT_DIR,
      sessionId: 'director-subagent',
      abort: new AbortController().signal,
    });
    expect(traversal.metadata?.ok).toBe(false);
    expect(traversal.metadata?.reason).toBe('path-traversal-rejected');
  });

  it('wave7-climax-twists-fourfold-settlement.md exists in all 10 locales with preserved technical frontmatter and zero legacy mandatory-fourfold doctrine conflicts', () => {
    const bundledRoot = getCraftKbBundledDir();
    expect(bundledRoot).not.toBeNull();
    const relPath = path.join('payoff', 'wave7-climax-twists-fourfold-settlement.md');

    const forbiddenLegacyPatterns: ReadonlyArray<RegExp> = [
      /收官必落四重爽感结算/,
      /必须逐项兑现四重反馈/,
      /高潮收官必备/,
      /严守\s*\*\*章末未落地钩子/,
      /收官必落四重爽感結算/,
      /必須逐項兌現四重回饋/,
      /高潮收官必備/,
      /嚴守\s*\*\*章末未落地鉤子/,
      /Closings must execute all four payoffs/i,
      /Mandatory Climax Closing/i,
      /Cash out all four layers systematically/i,
      /決着後は必ず四重カタルシス精算/,
      /クライマックス締めくくり必須/,
      /必ず以下の4層を一つずつ精算せよ/,
      /마무리에는 반드시 4중 쾌감 결산/,
      /클라이맥스 마무리 필수 과제/,
      /반드시 4중 피드백을 하나씩 빠짐없이/,
      /cerrando siempre con las cuatro recompensas/i,
      /Cierre obligado tras el clímax/i,
      /debes liquidar punto por punto estas cuatro recompensas/i,
      /conclure impérativement par les quatre gratifications/i,
      /Passage obligé de fin de climax/i,
      /il faut solder ces quatre retours un par un/i,
      /Pflichtabschluss nach dem Höhepunkt/i,
      /Alle vier Rückzahlungs-Ebenen müssen einzeln eingelöst werden/i,
      /O desfecho obriga a liquidação quádrupla/i,
      /Fechamento obrigatório do clímax/i,
      /Финал требует четырёхкратного расчёта/i,
      /Обязательный итог кульминации/i,
    ];

    expect(CRAFT_KB_SUPPORTED_LOCALES).toHaveLength(10);
    for (const locale of CRAFT_KB_SUPPORTED_LOCALES) {
      const fullPath =
        locale === 'zh-CN'
          ? path.join(bundledRoot!, relPath)
          : path.join(bundledRoot!, 'locales', locale, relPath);
      expect(existsSync(fullPath), `missing ${locale} climax settlement guide`).toBe(true);

      const raw = readFileSync(fullPath, 'utf-8');
      const { frontmatter, body } = parseCraftMd(raw);
      expect(frontmatter.id, `${locale} frontmatter.id`).toBe(
        'wave7-climax-twists-fourfold-settlement',
      );
      expect(frontmatter.craft_type, `${locale} frontmatter.craft_type`).toBe('shuangdian');
      expect(frontmatter.rating_scope, `${locale} frontmatter.rating_scope`).toBe('general');
      expect(frontmatter.source, `${locale} frontmatter.source`).toBe(
        'closure-wave7-core-theory-2026',
      );
      expect(body.trim().length, `${locale} body non-empty`).toBeGreaterThan(200);
      expect(raw, `${locale} must reference 1–2 selective payoff rule`).toMatch(/1[–\-~〜]2/);

      for (const pattern of forbiddenLegacyPatterns) {
        expect(raw, `${locale} must not contain legacy conflicting phrase ${pattern}`).not.toMatch(
          pattern,
        );
      }
    }
  });
});
