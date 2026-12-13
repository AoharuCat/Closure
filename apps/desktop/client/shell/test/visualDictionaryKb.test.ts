import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof import('better-sqlite3');

const SHELL_ROOT = path.resolve(__dirname, '..');
const VISUAL_KB_DIR = path.join(SHELL_ROOT, 'resources', 'visual-kb');
const DB_PATH = path.join(VISUAL_KB_DIR, 'visual-dictionary.sqlite');
const MANIFEST_PATH = path.join(VISUAL_KB_DIR, 'manifest.json');

const FORBIDDEN_ADULT_TAGS = [
  'breasts',
  'large_breasts',
  'nipples',
  'nude',
  'naked',
  'pussy',
  'penis',
  'vaginal',
  'clitoris',
  'cum',
  'sex',
  'hentai',
  'ahegao',
  'bikini',
  'lingerie',
  'panties',
  'underwear',
  'bra',
  'swimsuit',
];

const STRICT_EXPLICIT_EN_RE =
  /\b(nsfw|r-?18g?|explicit|gore(?![ _-]+magala\b)|guro|self[ _-]+harm|dissect(?:ion|ed|ing)?|intestines?|severed[ _-]+(?:heads?|hands?|limbs?|arms?|legs?|fingers?)|disembodied|neck[ _-]+sliced|wrists?[ _-]+slashed|gushing[ _-]+out|spurting[ _-]+out|blood[ _-]+gushing|body[ _-]+horror|noose|rope[ _-]+around[ _-]+neck|heart[ _-]+out[ _-]+of[ _-]+chest|blood[ _-]+on[ _-]+eyeball|flesh[ _-]+mask|physical[ _-]+cutting|public[ _-]+indecency|exhibitionism|glory[ _-]+(?:wall|hole)|bestiality|zoophilia|necrophilia|snuff|ryona|vore|peeing|pissing|urination|scat|enema|ass[ _-]+focus|nude|naked|nipples?|areolae?|breasts?|boobs?|tits|titties|cleavage|bikini|lingerie|underwear|panties|bra|thong|pussy|vagina|vaginal|vulva|clitoris|penis|cock|dick|cum|cumshot|semen|orgasm|masturbat(?:e|ion|ing)|fellatio|cunnilingus|paizuri|handjob|blowjob|anal|anus|buttplug|dildo|vibrator|sex|hentai|ahegao|bdsm|shibari|bukkake|rape|incest|loli|shota|cameltoe|upskirt|futanari|mating[ _-]+press|topless|bottomless|uncensored|censored)\b/i;

const STRICT_EXPLICIT_ZH_RE =
  /(色情|露点|裸体|全裸|半裸|乳头|乳晕|乳房|巨乳|爆乳|阴部|私处|阴蒂|阴茎|肉棒|鸡巴|阴道|小穴|高潮|潮吹|射精|精液|自慰|手淫|口交|乳交|肛交|性交|做爱|内衣|内裤|胸罩|文胸|比基尼|情趣|里番|工口|18禁|按摩棒|跳蛋|割腕|割喉|自残|血肉内脏|内脏|解剖自己|自我解剖|满脑色色|色色|露胸|上吊|断头(?!台)|血肉内里|眼球摘取|挖眼|食人|拉链缝合躯体)/;

const R18G_REGRESSION_EN_RE =
  /\b(r-?18g?|guro|gore(?![ _-]+magala\b)|self[ _-]+harm|dissect(?:ion|ed|ing)?|intestines?|severed[ _-]+(?:heads?|hands?|limbs?|arms?|legs?|fingers?)|disembodied|neck[ _-]+sliced|wrists?[ _-]+slashed|gushing[ _-]+out|spurting[ _-]+out|blood[ _-]+gushing|explicit|nsfw)\b/i;

const R18G_REGRESSION_ZH_RE =
  /(r-?18g?|割腕|割喉|自残|血肉内脏|内脏|解剖自己|自我解剖|满脑色色|色色|露胸)/i;

const SAFE_ENGLISH_EXCEPTIONS = new Set([
  'breast_pocket',
  'double-breasted',
  'breastplate',
  'gore_magala',
]);

describe('Visual Knowledge Base (visual-dictionary.sqlite)', () => {
  let db: InstanceType<typeof Database>;

  beforeAll(() => {
    expect(fs.existsSync(DB_PATH)).toBe(true);
    expect(fs.existsSync(MANIFEST_PATH)).toBe(true);
    db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
  });

  afterAll(() => {
    db?.close();
  });

  it('exposes all required tables, FTS5 virtual tables, and fail-closed views', () => {
    const objects = db
      .prepare(`SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view')`)
      .all() as Array<{ name: string; type: string }>;
    const names = new Set(objects.map((o) => o.name));

    for (const required of [
      'visual_tags',
      'visual_tags_fts',
      'visual_recipes',
      'visual_recipes_fts',
      'visual_guides',
      'visual_guides_fts',
      'visual_credits_attributions',
      'v_general_tags',
      'v_general_recipes',
      'v_general_guides',
    ]) {
      expect(names.has(required)).toBe(true);
    }
  });

  it('isolates all adult_only / nsfw=1 records with 0 leaks into v_general_* views', () => {
    const adultTagsTotal = (
      db.prepare(`SELECT COUNT(*) AS c FROM visual_tags WHERE rail = 'adult_only'`).get() as {
        c: number;
      }
    ).c;
    expect(adultTagsTotal).toBeGreaterThan(5000);

    for (const view of ['v_general_tags', 'v_general_recipes', 'v_general_guides']) {
      const nonGeneral = (
        db.prepare(`SELECT COUNT(*) AS c FROM ${view} WHERE rail != 'general'`).get() as {
          c: number;
        }
      ).c;
      expect(nonGeneral).toBe(0);
    }

    const placeholders = FORBIDDEN_ADULT_TAGS.map(() => '?').join(', ');
    const leakedForbidden = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM v_general_tags WHERE tag_norm IN (${placeholders})`)
        .get(...FORBIDDEN_ADULT_TAGS) as { c: number }
    ).c;
    expect(leakedForbidden).toBe(0);

    for (const badTerm of [
      'breasts',
      'nude',
      'nipples',
      'bikini',
      'panties',
      'pussy',
      'hentai',
      'sex',
      'r18',
    ]) {
      const ftsHits = db
        .prepare(
          `SELECT t.tag_norm FROM visual_tags_fts f JOIN v_general_tags t ON t.id = f.rowid WHERE visual_tags_fts MATCH ?`,
        )
        .all(badTerm) as Array<{ tag_norm: string }>;
      expect(ftsHits).toEqual([]);
    }

    for (const row of db
      .prepare(`SELECT tag_norm, tag_space, zh_aliases FROM v_general_tags`)
      .iterate() as Iterable<{ tag_norm: string; tag_space: string; zh_aliases: string }>) {
      if (SAFE_ENGLISH_EXCEPTIONS.has(row.tag_norm)) continue;
      const zhSpaced = row.zh_aliases.replace(/[_/]+/g, ' ');
      expect(STRICT_EXPLICIT_EN_RE.test(row.tag_space)).toBe(false);
      expect(STRICT_EXPLICIT_EN_RE.test(zhSpaced)).toBe(false);
      expect(STRICT_EXPLICIT_ZH_RE.test(row.zh_aliases)).toBe(false);
    }

    for (const row of db
      .prepare(
        `SELECT recipe_key, title, prompt_positive, prompt_negative, char_captions_json, nlu_notes, tags_json, source_section FROM v_general_recipes`,
      )
      .iterate() as Iterable<{
      recipe_key: string;
      title: string;
      prompt_positive: string;
      prompt_negative: string;
      char_captions_json: string;
      nlu_notes: string;
      tags_json: string;
      source_section: string;
    }>) {
      const text = [
        row.title,
        row.prompt_positive,
        row.prompt_negative,
        row.char_captions_json,
        row.nlu_notes,
        row.tags_json,
        row.source_section,
      ]
        .join(' ')
        .replace(/[_/]+/g, ' ');
      expect(STRICT_EXPLICIT_EN_RE.test(text)).toBe(false);
      expect(STRICT_EXPLICIT_ZH_RE.test(text)).toBe(false);
    }

    for (const row of db
      .prepare(`SELECT guide_key, title, summary, rules_json, examples_json FROM v_general_guides`)
      .iterate() as Iterable<{
      guide_key: string;
      title: string;
      summary: string;
      rules_json: string;
      examples_json: string;
    }>) {
      const text = [row.title, row.summary, row.rules_json, row.examples_json]
        .join(' ')
        .replace(/[_/]+/g, ' ');
      expect(STRICT_EXPLICIT_EN_RE.test(text)).toBe(false);
      expect(STRICT_EXPLICIT_ZH_RE.test(text)).toBe(false);
    }
  });

  it('supports bilingual Chinese/English FTS5 retrieval across tags, artists, meta, genres, covers, and guides', () => {
    // 1. Tag bilingual + multi-synonym + Cat 5 Meta + Cat 1 Artist + V5 control recall
    const tagCases: Array<[string, string]> = [
      ['女孩', '1girl'],
      ['汉服', 'hanfu'],
      ['油纸伞', 'oil-paper_umbrella'],
      ['watercolor', 'watercolor_(medium)'],
      ['wlop', 'artist:wlop'],
      ['complexity', 'high_complexity'],
    ];
    for (const [query, expectedTag] of tagCases) {
      const hits = db
        .prepare(
          `SELECT t.tag_norm
           FROM visual_tags_fts f
           JOIN v_general_tags t ON t.id = f.rowid
           WHERE visual_tags_fts MATCH ?
           ORDER BY t.popularity DESC
           LIMIT 25`,
        )
        .all(query) as Array<{ tag_norm: string }>;
      expect(hits.some((h) => h.tag_norm === expectedTag)).toBe(true);
    }

    // Disambiguation parens preserved & dirty studioDictionary keys cleaned
    const wc = db
      .prepare(`SELECT preserve_parens FROM v_general_tags WHERE tag_norm = 'watercolor_(medium)'`)
      .get() as { preserve_parens: number } | undefined;
    expect(wc?.preserve_parens).toBe(1);
    const cleanDuo = db
      .prepare(`SELECT tag_norm FROM v_general_tags WHERE tag_norm = 'duo'`)
      .get() as { tag_norm: string } | undefined;
    expect(cleanDuo?.tag_norm).toBe('duo');

    // 2. 5 Web-novel genre presets + 3 cover platform presets + style/lighting/composition FTS5
    const recipeCases: Array<[string, string]> = [
      ['东方玄幻', 'genre_xianxia_cultivation'],
      ['都市异能', 'genre_urban_supernatural_ln'],
      ['西幻史诗', 'genre_western_fantasy_epic'],
      ['科幻赛博', 'genre_scifi_cyberpunk'],
      ['悬疑古风', 'genre_ancient_mystery'],
      ['起点', 'cover_qidian_tomato_3x4'],
      ['轻小说', 'cover_light_novel_b6'],
      ['晋江', 'cover_jjwxc_aesthetic'],
    ];
    for (const [query, expectedKey] of recipeCases) {
      const hits = db
        .prepare(
          `SELECT r.recipe_key
           FROM visual_recipes_fts f
           JOIN v_general_recipes r ON r.id = f.rowid
           WHERE visual_recipes_fts MATCH ?
           LIMIT 20`,
        )
        .all(query) as Array<{ recipe_key: string }>;
      expect(hits.some((h) => h.recipe_key === expectedKey)).toBe(true);
    }

    for (const term of ['画师', '构图', '光影']) {
      const hits = db
        .prepare(
          `SELECT r.recipe_key FROM visual_recipes_fts f JOIN v_general_recipes r ON r.id = f.rowid WHERE visual_recipes_fts MATCH ? LIMIT 5`,
        )
        .all(term) as Array<{ recipe_key: string }>;
      expect(hits.length).toBeGreaterThan(0);
    }

    // 3. Guides FTS5 recall (V4.5/V5 hybrid, Text:, coords, Opus, UC pitfalls)
    for (const term of [
      '画师',
      '混写',
      '自然语言',
      'Text',
      'coords',
      'Opus',
      '构图',
      '光影',
      '负向',
    ]) {
      const hits = db
        .prepare(
          `SELECT g.guide_key FROM visual_guides_fts f JOIN v_general_guides g ON g.id = f.rowid WHERE visual_guides_fts MATCH ? LIMIT 5`,
        )
        .all(term) as Array<{ guide_key: string }>;
      expect(hits.length).toBeGreaterThan(0);
    }
  });

  it('includes distilled general recipes and guides from both N4.5 and N5 codex with accurate attribution', () => {
    const n45Recipes = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM v_general_recipes WHERE source_doc LIKE '%N4.5%'`)
        .get() as { c: number }
    ).c;
    const n5Recipes = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM v_general_recipes WHERE source_doc LIKE '%N5%'`)
        .get() as { c: number }
    ).c;
    const n45Guides = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM v_general_guides WHERE source_doc LIKE '%N4.5%'`)
        .get() as { c: number }
    ).c;
    const n5Guides = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM v_general_guides WHERE source_doc LIKE '%N5%'`)
        .get() as { c: number }
    ).c;

    expect(n45Recipes).toBeGreaterThan(0);
    expect(n5Recipes).toBeGreaterThan(0);
    expect(n45Guides).toBeGreaterThan(0);
    expect(n5Guides).toBeGreaterThan(0);

    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as {
      counts: {
        recipesFromN45: number;
        recipesFromN5: number;
        guidesFromN45: number;
        guidesFromN5: number;
        creditsTotal: number;
      };
      leakAudit: {
        generalViewsAdultCount: number;
        sensitiveTermHits: number;
        verified: boolean;
      };
    };

    expect(manifest.counts.recipesFromN45).toBe(n45Recipes);
    expect(manifest.counts.recipesFromN5).toBe(n5Recipes);
    expect(manifest.counts.guidesFromN45).toBe(n45Guides);
    expect(manifest.counts.guidesFromN5).toBe(n5Guides);
    expect(manifest.counts.creditsTotal).toBe(20);
    expect(manifest.leakAudit.verified).toBe(true);
    expect(manifest.leakAudit.generalViewsAdultCount).toBe(0);
    expect(manifest.leakAudit.sensitiveTermHits).toBe(0);
  });

  it('guarantees zero R18G / gore / self-harm / explicit / 色色 / 露胸 leaks in v_general_recipes and 100% manifest integrity', () => {
    const r18gHits: Array<{ recipe_key: string; title: string; match: string }> = [];
    for (const row of db
      .prepare(
        `SELECT recipe_key, title, prompt_positive, prompt_negative, char_captions_json, nlu_notes, tags_json, source_section FROM v_general_recipes`,
      )
      .iterate() as Iterable<{
      recipe_key: string;
      title: string;
      prompt_positive: string;
      prompt_negative: string;
      char_captions_json: string;
      nlu_notes: string;
      tags_json: string;
      source_section: string;
    }>) {
      const corpus = [
        row.title,
        row.prompt_positive,
        row.prompt_negative,
        row.char_captions_json,
        row.nlu_notes,
        row.tags_json,
        row.source_section,
      ]
        .join(' ')
        .replace(/[_/]+/g, ' ');
      const enMatch = corpus.match(R18G_REGRESSION_EN_RE);
      const zhMatch = corpus.match(R18G_REGRESSION_ZH_RE);
      if (enMatch || zhMatch) {
        r18gHits.push({
          recipe_key: row.recipe_key,
          title: row.title,
          match: enMatch?.[0] ?? zhMatch?.[0] ?? 'unknown',
        });
      }
    }
    expect(r18gHits).toEqual([]);

    // Confirm benign apparel / Monster Hunter exemptions remain intact in general rail
    for (const safeTag of ['gore_magala', 'double-breasted', 'breastplate']) {
      const tagRow = db
        .prepare(`SELECT tag_norm FROM v_general_tags WHERE tag_norm = ?`)
        .get(safeTag) as { tag_norm: string } | undefined;
      expect(tagRow?.tag_norm).toBe(safeTag);
    }
    // Confirm manifest.json SHA-256, byte size, and live COUNT(*) are 100% in sync
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as {
      dbSizeBytes: number;
      dbSha256: string;
      sources?: {
        dsoCsvPresent?: boolean;
        v5ControlsPresent?: boolean;
        seedPaths?: Record<string, string>;
        n45GeneralDocxPresent?: boolean;
        n5GeneralDocxPresent?: boolean;
      };
      counts: {
        tagsTotal: number;
        tagsGeneral: number;
        tagsAdultOnly: number;
        recipesTotal: number;
        recipesGeneral: number;
        guidesTotal: number;
        guidesGeneral: number;
        v5ControlsCount?: number;
      };
    };

    const goreMagalaRecipeCount = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM v_general_recipes WHERE LOWER(prompt_positive) LIKE '%gore magala%'`,
        )
        .get() as { c: number }
    ).c;
    if (manifest.sources?.n45GeneralDocxPresent || manifest.sources?.n5GeneralDocxPresent) {
      expect(goreMagalaRecipeCount).toBeGreaterThan(0);
    }

    expect(manifest.counts.tagsTotal).toBeGreaterThanOrEqual(50000);
    if (manifest.counts.v5ControlsCount !== undefined) {
      expect(manifest.counts.v5ControlsCount).toBeGreaterThanOrEqual(16);
    }
    if (manifest.sources?.seedPaths) {
      for (const relPath of Object.values(manifest.sources.seedPaths)) {
        expect(relPath).not.toMatch(/^[A-Za-z]:[/\\]|^\/Users\/|^\/home\//);
      }
    }
    const actualBytes = fs.statSync(DB_PATH).size;
    const actualSha = createHash('sha256').update(fs.readFileSync(DB_PATH)).digest('hex');
    expect(manifest.dbSizeBytes).toBe(actualBytes);
    expect(manifest.dbSha256).toBe(actualSha);
    expect(manifest.counts.tagsTotal).toBe(
      (db.prepare(`SELECT COUNT(*) AS c FROM visual_tags`).get() as { c: number }).c,
    );
    expect(manifest.counts.tagsGeneral).toBe(
      (db.prepare(`SELECT COUNT(*) AS c FROM v_general_tags`).get() as { c: number }).c,
    );
    expect(manifest.counts.tagsAdultOnly).toBe(
      (
        db.prepare(`SELECT COUNT(*) AS c FROM visual_tags WHERE rail = 'adult_only'`).get() as {
          c: number;
        }
      ).c,
    );
    expect(manifest.counts.recipesTotal).toBe(
      (db.prepare(`SELECT COUNT(*) AS c FROM visual_recipes`).get() as { c: number }).c,
    );
    expect(manifest.counts.recipesGeneral).toBe(
      (db.prepare(`SELECT COUNT(*) AS c FROM v_general_recipes`).get() as { c: number }).c,
    );
    expect(manifest.counts.guidesTotal).toBe(
      (db.prepare(`SELECT COUNT(*) AS c FROM visual_guides`).get() as { c: number }).c,
    );
    expect(manifest.counts.guidesGeneral).toBe(
      (db.prepare(`SELECT COUNT(*) AS c FROM v_general_guides`).get() as { c: number }).c,
    );
  });

  it('contains all 20 formal visual_credits_attributions records with authors and licenses', () => {
    const rows = db
      .prepare(
        `SELECT pack_id, name, authors, source_url, license_spdx, license_notice, scope_summary
         FROM visual_credits_attributions
         ORDER BY sort_order ASC`,
      )
      .all() as Array<{
      pack_id: string;
      name: string;
      authors: string;
      source_url: string;
      license_spdx: string;
      license_notice: string;
      scope_summary: string;
    }>;

    expect(rows).toHaveLength(20);
    for (const r of rows) {
      expect(r.pack_id.trim().length).toBeGreaterThan(0);
      expect(r.name.trim().length).toBeGreaterThan(0);
      expect(r.authors.trim().length).toBeGreaterThan(0);
      expect(r.source_url.trim().length).toBeGreaterThan(0);
      expect(r.license_spdx.trim().length).toBeGreaterThan(0);
      expect(r.license_notice.trim().length).toBeGreaterThan(0);
      expect(r.scope_summary.trim().length).toBeGreaterThan(0);
    }

    const corpus = rows.map((r) => `${r.name} | ${r.authors} | ${r.license_spdx}`).join('\n');
    for (const requiredCredit of [
      '一般所长',
      'NovelAI Prompt Studio',
      'PromptCard-Studio',
      'DanbooruSearchOnline',
      'a1111-sd-webui-tagcomplete',
      'NekoAI-JS',
      'Konva',
      'perfect-freehand',
      '@tanstack/react-virtual',
      'Real-ESRGAN',
      'waifu2x',
      'Camie Tagger v2',
      'JoyTag',
      'WD14',
      'Florence-2',
      'TIPO',
    ]) {
      expect(corpus).toContain(requiredCredit);
    }
  });
});
